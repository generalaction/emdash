import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { daemonPaths } from './paths';
import { isProcessAlive, writePidFile } from './pid-file';
import { stopDaemon } from './stop';

const health = {
  status: 'ok' as const,
  version: '1.2.3',
  uptimeMs: 10,
  protocolVersion: '1.0.0',
};

// A process that has exited but whose parent has not collected it yet (a zombie) still answers
// signal 0. That happens when the daemon's adoptive parent reaps late or never, such as a
// container whose first process is not an init. Telling a zombie apart needs /proc, so these
// tests run on Linux only; macOS is left as it was (launchd collects exited processes at once).
const spawned: ChildProcess[] = [];
const children: number[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const pid of children.splice(0)) killQuietly(pid);
  for (const child of spawned.splice(0)) child.kill('SIGKILL');
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function killQuietly(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** The process's state letter, read after the last ')' of its command name. */
function state(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.charAt(stat.lastIndexOf(')') + 2);
}

/** Polls a condition about another process; never used as a fixed delay. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 5));
}

/**
 * Starts a long-lived child under a parent that can never collect it: the shell backgrounds
 * `sleep`, prints its pid, then replaces itself with a plain `sleep`, which never waits for
 * children. Resolves only once that exec has happened, so whatever ends the child afterwards
 * leaves it uncollected.
 */
async function childOfNonReapingParent(): Promise<number> {
  const parent = spawn('sh', ['-c', 'sleep 300 & echo $!; exec sleep 301'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  spawned.push(parent);
  const line = await new Promise<string>((resolve) => parent.stdout!.once('data', resolve));
  const pid = Number(String(line).trim());
  children.push(pid);
  await until(
    () =>
      readFileSync(`/proc/${parent.pid}/cmdline`, 'utf8').split('\u0000').join(' ') === 'sleep 301 '
  );
  return pid;
}

describe.skipIf(process.platform !== 'linux')('a daemon whose parent does not reap it', () => {
  it('counts an exited but uncollected process as not alive', async () => {
    const pid = await childOfNonReapingParent();
    process.kill(pid, 'SIGKILL');
    await until(() => state(pid) === 'Z');

    expect(isProcessAlive(pid)).toBe(false);
  });

  it('counts a running process as alive', async () => {
    const pid = await childOfNonReapingParent();

    expect(isProcessAlive(pid)).toBe(true);
  });

  it('reads the state after the last parenthesis of the command name', async () => {
    // A running process named `a) Z b` (a shell blocked in its own `read`, no children): reading
    // after the first ')' would see 'Z'.
    const named = spawn('bash', ['-c', 'printf "a) Z b" > /proc/$$/comm; read -r _'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    spawned.push(named);
    await until(() => readFileSync(`/proc/${named.pid}/stat`, 'utf8').includes('(a) Z b)'));

    expect(isProcessAlive(named.pid!)).toBe(true);
  });

  it('lets stop succeed as soon as the daemon has exited', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-stop-unreaped-'));
    dirs.push(dir);
    const socketPath = join(dir, 'ws.sock');
    const pid = await childOfNonReapingParent();
    await writePidFile(daemonPaths(socketPath).pidPath, pid);

    const started = performance.now();
    // A live daemon's socket answers health; once the process has exited nothing listens.
    const result = await stopDaemon({
      socketPath,
      probe: async () =>
        state(pid) === 'Z'
          ? { success: false, error: { type: 'not-running' as const, message: 'connect ENOENT' } }
          : { success: true, data: health },
    });

    expect(result).toMatchObject({ success: true, data: { status: 'stopped', pid } });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(state(pid)).toBe('Z');
  }, 10_000);
});
