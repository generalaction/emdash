import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { daemonPaths } from './paths';
import { isProcessAlive, writePidFile } from './pid-file';
import { stopDaemon } from './stop';

// A process that has exited but whose parent has not collected it yet (a zombie) still answers
// signal 0. That happens when the daemon's adoptive parent reaps late or never, such as a
// container whose first process is not an init. Telling a zombie apart needs /proc, so these
// tests run on Linux only; macOS is left as it was (launchd collects exited processes at once).
const parents: ChildProcess[] = [];
afterEach(() => {
  for (const parent of parents.splice(0)) parent.kill('SIGKILL');
});

/**
 * Starts `sleep <seconds>` under a parent that never waits for it: the shell backgrounds it,
 * prints its pid, then replaces itself with a plain `sleep`, which never reaps children.
 */
async function unreapedChild(seconds: number): Promise<number> {
  const parent = spawn('sh', ['-c', `sleep ${seconds} & echo $!; exec sleep 120`], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  parents.push(parent);
  const line = await new Promise<string>((resolve) => parent.stdout!.once('data', resolve));
  return Number(String(line).trim());
}

function state(pid: number): string {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
}

async function untilZombie(pid: number): Promise<void> {
  while (state(pid) !== 'Z') await new Promise((resolve) => setTimeout(resolve, 10));
}

describe.skipIf(process.platform !== 'linux')('a daemon whose parent does not reap it', () => {
  it('counts an exited but uncollected process as not alive', async () => {
    const pid = await unreapedChild(0);
    await untilZombie(pid);

    expect(isProcessAlive(pid)).toBe(false);
  });

  it('counts a running process as alive', async () => {
    const pid = await unreapedChild(60);

    expect(isProcessAlive(pid)).toBe(true);
  });

  it('reads the state after the last parenthesis of the command name', async () => {
    // A running process named `a) Z b`: reading after the first ')' would see 'Z'.
    const named = spawn(
      'bash',
      ['-c', 'printf "a) Z b" > /proc/$$/comm; while :; do sleep 1; done'],
      {
        stdio: 'ignore',
      }
    );
    parents.push(named);
    while (!readFileSync(`/proc/${named.pid}/stat`, 'utf8').includes('(a) Z b)')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(isProcessAlive(named.pid!)).toBe(true);
  });

  it('lets stop succeed as soon as the daemon has exited', async () => {
    const socketPath = join(await mkdtemp(join(tmpdir(), 'emdash-stop-unreaped-')), 'ws.sock');
    const pid = await unreapedChild(60);
    await writePidFile(daemonPaths(socketPath).pidPath, pid);

    const started = performance.now();
    const result = await stopDaemon({ socketPath });

    expect(result).toMatchObject({ success: true, data: { status: 'stopped', pid } });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(state(pid)).toBe('Z');
  }, 10_000);
});
