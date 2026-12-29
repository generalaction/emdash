import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PROTOCOL_VERSION, workspaceWireContract } from '@emdash/core/workspace-server';
import { client as createClient, connect, streamTransport } from '@emdash/wire/rpc';
import { build } from 'tsdown';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import buildConfig from '../tsdown.config';

const appDirectory = resolve(import.meta.dirname, '..');
// Workers that start with the server; LSP and provider usage start on first use.
const EAGER_WORKERS = 14;

type Server = { child: ChildProcessWithoutNullStreams; pids: number[] };

const started: ChildProcessWithoutNullStreams[] = [];
const startedPids = new Set<number>();
let bundleDirectory: string;
let home: string;

// Real processes: the bundled server and every runtime worker it starts.
describe.skipIf(process.platform === 'win32')('serve --stdio process', () => {
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'emdash-stdio-process-'));
    // Inside the package, so the bundles resolve its native dependencies.
    const cacheDirectory = join(appDirectory, 'node_modules', '.cache');
    await mkdir(cacheDirectory, { recursive: true });
    bundleDirectory = await mkdtemp(join(cacheDirectory, 'stdio-process-'));
    await build({
      ...buildConfig,
      config: false,
      cwd: appDirectory,
      outDir: bundleDirectory,
      sourcemap: false,
      logLevel: 'silent',
    });
  }, 120_000);

  afterEach(() => {
    for (const child of started.splice(0)) child.kill('SIGKILL');
    for (const pid of startedPids) if (isRunning(pid)) process.kill(pid, 'SIGKILL');
    startedPids.clear();
  });

  afterAll(async () => {
    await rm(home, { recursive: true, force: true });
    await rm(bundleDirectory, { recursive: true, force: true });
  });

  it('exits 0 and leaves no workers behind when stdin ends', async () => {
    const server = await startServer();
    // The check below can tell a running process from a stopped one.
    expect(server.pids.filter(isRunning)).toEqual(server.pids);

    server.child.stdin.end();

    expect(await exitOf(server.child)).toEqual([0, null]);
    await expectAllStopped(server.pids);
  }, 60_000);

  it('exits 0 when stdin ends before the server is ready', async () => {
    const child = spawnServer();
    child.stdin.end();

    expect(await exitOf(child)).toEqual([0, null]);
  }, 60_000);

  it('exits 0 when every pipe closes before the server is ready', async () => {
    const child = spawnServer();
    // As when an SSH connection drops: the startup line has no stderr to go to.
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();

    expect(await exitOf(child)).toEqual([0, null]);
  }, 60_000);

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'exits with the %s code when stdin ends at the same time',
    async (signal, exitCode) => {
      const server = await startServer();

      server.child.kill(signal);
      server.child.stdin.end();

      expect(await exitOf(server.child)).toEqual([exitCode, null]);
      await expectAllStopped(server.pids);
    },
    60_000
  );
});

function spawnServer(): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [join(bundleDirectory, 'index.mjs'), 'serve', '--stdio'], {
    cwd: home,
    env: { ...process.env, HOME: home },
  });
  started.push(child);
  child.stderr.resume();
  return child;
}

/** Starts a server and completes real calls, so every worker is up. */
async function startServer(): Promise<Server> {
  const child = spawnServer();
  const wire = createClient(
    workspaceWireContract,
    connect(streamTransport(child.stdout, child.stdin))
  );
  await expect(
    wire.initialize({
      protocolVersion: PROTOCOL_VERSION,
      client: { id: 'stdio-process-test', appVersion: 'test' },
    })
  ).resolves.toMatchObject({ success: true });
  await expect(wire.health(undefined)).resolves.toMatchObject({ status: 'ok' });

  const pids = [child.pid!, ...childPids(child.pid!)];
  for (const pid of pids) startedPids.add(pid);
  expect(pids).toHaveLength(1 + EAGER_WORKERS);
  return { child, pids };
}

function processTable(): Array<{ pid: number; ppid: number; stat: string; command: string }> {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat=,command='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => {
      const [pid, ppid, stat, ...command] = line.trim().split(/\s+/);
      return { pid: Number(pid), ppid: Number(ppid), stat: stat!, command: command.join(' ') };
    });
}

/** Only worker processes: the server also runs short-lived shell and version probes. */
function childPids(parent: number): number[] {
  return processTable()
    .filter((entry) => entry.ppid === parent && entry.command.includes(bundleDirectory))
    .map((entry) => entry.pid);
}

function isRunning(pid: number): boolean {
  return processTable().some((entry) => entry.pid === pid && !entry.stat.startsWith('Z'));
}

async function exitOf(child: ChildProcessWithoutNullStreams): Promise<unknown[]> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return [child.exitCode, child.signalCode];
  }
  return once(child, 'exit', { signal: AbortSignal.timeout(20_000) });
}

async function expectAllStopped(pids: number[]): Promise<void> {
  await expect.poll(() => pids.filter(isRunning), { timeout: 5_000 }).toEqual([]);
}
