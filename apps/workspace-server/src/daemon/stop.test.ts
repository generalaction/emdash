import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { daemonPaths } from './paths';
import { writePidFile } from './pid-file';
import { stopDaemon } from './stop';

const health = {
  status: 'ok' as const,
  version: '1.2.3',
  uptimeMs: 10,
  protocolVersion: '1.0.0',
};

// Above Linux's largest possible pid (2^22), so the liveness check never reads a real process.
const NO_SUCH_PID = 2 ** 30;

const serve = (socket: string) => ({
  separator: '\0' as const,
  text: [process.execPath, process.argv[1], 'serve', '--socket', socket].join('\0'),
});

describe('stopDaemon', () => {
  it('sends SIGTERM and waits for the daemon to stop', async () => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    await writePidFile(paths.pidPath, NO_SUCH_PID);
    let killed = false;
    using now = vi.spyOn(Date, 'now').mockReturnValue(100);

    const result = await stopDaemon({
      socketPath,
      timeoutMs: 100,
      readCommand: async () => {
        now.mockReturnValue(140);
        return serve(socketPath);
      },
      sleep: async () => {},
      signaler: (_pid, signal) => {
        if (signal === 'SIGTERM') killed = true;
        if (signal === 0 && killed) throw new Error('dead');
        return true;
      },
      probe: async (_socket, options) => {
        expect(killed).toBe(true);
        expect(options?.timeoutMs).toBe(60);
        return { success: false, error: { type: 'not-running', message: 'stopped' } };
      },
    });

    expect(result).toMatchObject({
      success: true,
      data: {
        status: 'stopped',
        pid: NO_SUCH_PID,
      },
    });
    await expect(readFile(paths.pidPath, 'utf8')).rejects.toThrow();
  });

  it('cleans up a stale pid file', async () => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    await writePidFile(paths.pidPath, NO_SUCH_PID);

    const result = await stopDaemon({
      socketPath,
      signaler: (_pid, signal) => {
        if (signal === 0) throw new Error('dead');
        return true;
      },
    });

    expect(result).toMatchObject({
      success: true,
      data: {
        status: 'not-running',
        pid: NO_SUCH_PID,
      },
    });
    await expect(readFile(paths.pidPath, 'utf8')).rejects.toThrow();
  });

  it('keeps the pid file and fails when it cannot be read', async () => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    await mkdir(paths.pidPath);

    const result = await stopDaemon({ socketPath });

    expect(result).toMatchObject({ success: false, error: { type: 'io' } });
    await expect(readFile(paths.pidPath)).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it.each([
    ['another program', { text: '/bin/sleep\u0000300', separator: '\0' as const }],
    ['ollama serve', { text: ['ollama', 'serve'].join('\0'), separator: '\0' as const }],
    [
      'another Node server',
      {
        text: ['node', 'other.js', 'serve', '--socket', '/other.sock'].join('\0'),
        separator: '\0' as const,
      },
    ],
    ['another socket', serve('/other.sock')],
    ['a gone or other-user process', null],
  ] as const)('does not signal %s even with a healthy listener', async (_name, command) => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    await writePidFile(paths.pidPath, NO_SUCH_PID);
    const signaler = vi.fn(() => true);
    const probe = vi.fn(async () => ({ success: true as const, data: health }));
    const result = await stopDaemon({
      socketPath,
      readCommand: async () => command,
      signaler,
      probe,
    });
    expect(signaler.mock.calls).toEqual([[NO_SUCH_PID, 0]]);
    expect(probe).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      data: { status: 'not-running', pid: NO_SUCH_PID },
    });
    await expect(readFile(paths.pidPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['denied', 'unknown launcher'])('keeps the pid for %s', async (reason) => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    await writePidFile(paths.pidPath, NO_SUCH_PID);
    const signaler = vi.fn(() => true);
    const result = await stopDaemon({
      socketPath,
      signaler,
      readCommand: async () => {
        if (reason === 'denied') throw new Error('ps unavailable');
        return {
          separator: '\0',
          text: ['node', 'other.js', 'serve', '--socket', socketPath].join('\0'),
        };
      },
    });
    expect(signaler.mock.calls).toEqual([[NO_SUCH_PID, 0]]);
    expect(result).toMatchObject({
      success: false,
      error: { message: expect.stringContaining(`pid ${NO_SUCH_PID}; check`) },
    });
    expect(await readFile(paths.pidPath, 'utf8')).toBe(`${NO_SUCH_PID}\n`);
  });

  it('treats ESRCH at SIGTERM as not-running', async () => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    await writePidFile(paths.pidPath, NO_SUCH_PID);
    const result = await stopDaemon({
      socketPath,
      readCommand: async () => serve(socketPath),
      signaler: (_pid, signal) => {
        if (signal === 'SIGTERM') throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        return true;
      },
    });
    expect(result).toMatchObject({ success: true, data: { status: 'not-running' } });
    await expect(readFile(paths.pidPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'emdash-workspace-daemon-stop-'));
  dirs.push(dir);
  return join(dir, 'workspace.sock');
}
