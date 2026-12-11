import { ChildProcess, spawn as nodeSpawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTestWorkspaceWireController } from '../testing/controller';
import { serveSocket, type SocketServeHandle } from '../wire/serve-socket';
import * as lock from './lock';
import { daemonPaths } from './paths';
import { probeDaemon } from './probe';
import { startDaemon, type SpawnDaemon, type StartDaemonOptions } from './start';

const health = {
  status: 'ok' as const,
  version: '1.2.3',
  uptimeMs: 10,
  protocolVersion: '1.0.0',
};

describe('startDaemon', () => {
  it.each(['dead', 'unrelated', 'different socket', 'ours', 'unknown'])(
    'handles a %s pid before spawning',
    async (state) => {
      const dir = await mkdtemp(join(tmpdir(), 'emdash-cleanup-'));
      const socketPath = join(dir, 'ws.sock');
      const { pidPath } = daemonPaths(socketPath);
      try {
        await writeFile(pidPath, '1073741824\n');
        await writeFile(socketPath, 'stale socket');
        const spawn = vi.fn<SpawnDaemon>(() => new ChildProcess());
        const readCommand = vi.fn(async () => {
          if (state === 'unknown') throw new Error('ps unavailable');
          const args =
            state === 'unrelated'
              ? ['pnpm', 'run', 'serve']
              : [
                  process.execPath,
                  process.argv[1],
                  'serve',
                  '--socket',
                  state === 'ours' ? socketPath : '/other.sock',
                ];
          return { text: args.join('\0'), separator: '\0' as const };
        });
        const result = await startDaemon({
          socketPath,
          spawn,
          readCommand,
          signaler: () => {
            if (state === 'dead') throw new Error('dead');
            return true;
          },
          probe: async () =>
            spawn.mock.calls.length
              ? { success: true, data: health }
              : { success: false, error: { type: 'not-running', message: 'missing' } },
        });
        const blocked = state === 'ours' || state === 'unknown';
        expect(spawn).toHaveBeenCalledTimes(blocked ? 0 : 1);
        expect(readCommand).toHaveBeenCalledTimes(state === 'dead' ? 0 : 1);
        if (blocked) {
          expect(result).toMatchObject({
            success: false,
            error: { type: state === 'ours' ? 'unhealthy' : 'identity' },
          });
          expect(await readFile(pidPath, 'utf8')).toBe('1073741824\n');
          expect(await readFile(socketPath, 'utf8')).toBe('stale socket');
        } else {
          expect(result).toMatchObject({ success: true, data: { status: 'started' } });
          await expect(readFile(pidPath)).rejects.toMatchObject({ code: 'ENOENT' });
          await expect(readFile(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  );

  it('does not spawn when the daemon is already healthy', async () => {
    const socketPath = await tempSocketPath();
    const spawn = vi.fn<SpawnDaemon>();

    const result = await startDaemon({
      socketPath,
      spawn,
      probe: async () => ({ success: true, data: health }),
    });

    expect(result).toMatchObject({
      success: true,
      data: {
        status: 'already-running',
      },
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('spawns serve and waits for health when the daemon is absent', async () => {
    const socketPath = await tempSocketPath();
    const unref = vi.fn();
    const spawn = vi.fn<SpawnDaemon>(() => Object.assign(new ChildProcess(), { pid: 1234, unref }));
    let probeCount = 0;

    const result = await startDaemon({
      socketPath,
      entrypoint: '/tmp/entry.mjs',
      execPath: '/usr/bin/node',
      spawn,
      probe: async () => {
        probeCount += 1;
        return probeCount === 1
          ? { success: false, error: { type: 'not-running' as const, message: 'missing' } }
          : { success: true, data: health };
      },
    });

    expect(result).toMatchObject({
      success: true,
      data: {
        status: 'started',
        pid: 1234,
      },
    });
    expect(spawn).toHaveBeenCalledWith(
      '/usr/bin/node',
      ['/tmp/entry.mjs', 'serve', '--socket', socketPath],
      expect.objectContaining({ detached: true })
    );
    expect(unref).toHaveBeenCalledTimes(1);
  });

  it('leaves a still-booting child alive at the deadline', async () => {
    const socketPath = await tempSocketPath();
    const entrypoint = `${socketPath}.cjs`;
    await writeFile(entrypoint, 'setInterval(() => {}, 1000)');
    let child: ChildProcess | undefined;
    try {
      const result = await startDaemon({
        socketPath,
        entrypoint,
        timeoutMs: 200,
        spawn: (...args) => (child = nodeSpawn(...args)),
      });
      expect(result).toMatchObject({
        success: false,
        error: { type: 'timeout', message: `connect ENOENT ${socketPath}` },
      });
      expect(child?.exitCode).toBeNull();
    } finally {
      child?.kill();
    }
  });

  it.each([
    ['process.exit(42)', 'exited with code 42'],
    ['process.kill(process.pid, "SIGTERM")', 'killed by signal SIGTERM'],
  ])('reports %s immediately even during an outstanding health probe', async (exit, status) => {
    const socketPath = await tempSocketPath();
    const entrypoint = `${socketPath}.cjs`;
    await writeFile(entrypoint, exit);
    const missing = { success: false, error: { type: 'not-running', message: 'missing' } } as const;
    const probe = vi
      .fn<NonNullable<StartDaemonOptions['probe']>>()
      .mockResolvedValueOnce(missing)
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValue(missing);
    const result = await startDaemon({ socketPath, entrypoint, timeoutMs: 30_000, probe });
    expect(result).toEqual({
      success: false,
      error: { type: 'spawn', message: `serve child ${status}\nServer log: ${socketPath}.log` },
    });
  });

  it.each(['health first', 'exit first'])('prefers the answering server: %s', async (order) => {
    const socketPath = await tempSocketPath();
    let server: SocketServeHandle | undefined;
    let child: ChildProcess | undefined;
    const contender = `process.on('message', () => require('node:net').createServer()
      .on('error', e => process.exit(e.code === 'EADDRINUSE' ? 1 : 2)).listen(process.argv[1]))`;
    const collide = async () => {
      const exited = once(child!, 'exit');
      child!.send('bind');
      expect(await exited).toEqual([1, null]);
    };
    const withLock = lock.withFileLock;
    try {
      if (order === 'health first') {
        // Hold lock teardown until the real losing child exits, after the successful probe.
        vi.spyOn(lock, 'withFileLock').mockImplementationOnce(async (path, fn, options) => {
          const result = await withLock(path, fn, options);
          await collide();
          return result;
        });
      }
      const result = await startDaemon({
        socketPath,
        spawn: () =>
          (child = nodeSpawn(process.execPath, ['-e', contender, socketPath], {
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          })),
        probe: async (...args) => {
          if (child && !server) {
            server = await serveSocket(createTestWorkspaceWireController(), { socketPath });
            if (order === 'exit first') await collide();
          }
          return probeDaemon(...args);
        },
      });
      expect(result).toMatchObject({
        success: true,
        data: { status: order === 'health first' ? 'started' : 'already-running' },
      });
      expect(child?.exitCode).toBe(1);
    } finally {
      vi.restoreAllMocks();
      child?.kill();
      await server?.dispose();
    }
  });

  it('collects a dead child whose exit notification is still queued at the deadline', async () => {
    const socketPath = await tempSocketPath();
    const child = Object.assign(new ChildProcess(), { pid: 1234, unref: vi.fn() });
    const result = await startDaemon({
      socketPath,
      spawn: () => child,
      probe: async () => ({
        success: false,
        error: { type: 'not-running', message: `connect ENOENT ${socketPath}` },
      }),
      timeoutMs: 1,
      retryMs: 1,
      signaler: () => {
        // Model kill(pid, 0) reporting ESRCH before libuv delivers the exit status.
        setImmediate(() => child.emit('exit', 42, null));
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      },
    });
    expect(result).toEqual({
      success: false,
      error: {
        type: 'spawn',
        message: `serve child exited with code 42\nServer log: ${socketPath}.log`,
      },
    });
  });

  it('reports an asynchronous spawn error without waiting for health', async () => {
    const socketPath = await tempSocketPath();
    const result = await startDaemon({
      socketPath,
      execPath: `${socketPath}.missing`,
      timeoutMs: 30_000,
    });
    expect(result).toMatchObject({
      success: false,
      error: { type: 'spawn', message: expect.stringContaining('could not spawn serve: spawn') },
    });
  });

  it('fails instead of spawning when another start holds the lock', async () => {
    const socketPath = await tempSocketPath();
    await writeFile(daemonPaths(socketPath).lockPath, 'locked\n');

    const result = await startDaemon({
      socketPath,
      timeoutMs: 1,
      retryMs: 1,
      spawn: vi.fn<SpawnDaemon>(),
      probe: async () => ({
        success: false,
        error: { type: 'not-running' as const, message: 'missing' },
      }),
    });

    expect(result).toMatchObject({
      success: false,
      error: {
        type: 'lock',
      },
    });
  });
});

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'emdash-workspace-daemon-start-'));
  return join(dir, 'workspace.sock');
}
