import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { daemonPaths } from './paths';
import { writePidFile, type ProcessSignal } from './pid-file';
import { stopDaemon } from './stop';

const health = {
  status: 'ok' as const,
  version: '1.2.3',
  uptimeMs: 10,
  protocolVersion: '1.0.0',
};

// Above Linux's largest possible pid (2^22), so the liveness check never reads a real process.
const NO_SUCH_PID = 2 ** 30;

describe('stopDaemon', () => {
  it('sends SIGTERM and waits for the daemon to stop', async () => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    await writePidFile(paths.pidPath, NO_SUCH_PID);
    let killed = false;

    const result = await stopDaemon({
      socketPath,
      sleep: async () => {},
      signaler: (_pid, signal) => {
        if (signal === 'SIGTERM') killed = true;
        if (signal === 0 && killed) throw new Error('dead');
        return true;
      },
      probe: async () =>
        killed
          ? { success: false, error: { type: 'not-running' as const, message: 'stopped' } }
          : { success: true, data: health },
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

  it('does not signal a live process from a pid file whose socket has no listener', async () => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    // A same-user process that took over the pid of a daemon that died without cleaning up.
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      await once(unrelated, 'spawn');
      const pid = unrelated.pid!;
      await writePidFile(paths.pidPath, pid);

      const result = await stopDaemon({ socketPath, timeoutMs: 500 });
      // Had the child been signalled, Node would have collected it by now and recorded the signal.
      await delay(300);

      expect(unrelated.signalCode).toBeNull();
      expect(unrelated.exitCode).toBeNull();
      expect(result).toMatchObject({ success: true, data: { status: 'not-running', pid } });
      await expect(readFile(paths.pidPath, 'utf8')).rejects.toThrow();
    } finally {
      unrelated.kill('SIGKILL');
    }
  });

  it('still sends SIGTERM to a live daemon whose socket does not answer health', async () => {
    const socketPath = await tempSocketPath();
    const paths = daemonPaths(socketPath);
    await writePidFile(paths.pidPath, NO_SUCH_PID);
    const signals: ProcessSignal[] = [];

    const result = await stopDaemon({
      socketPath,
      sleep: async () => {},
      signaler: (_pid, signal = 'SIGTERM') => {
        if (signal === 0 && signals.includes('SIGTERM')) throw new Error('dead');
        signals.push(signal);
        return true;
      },
      probe: async () => ({
        success: false,
        error: { type: 'unhealthy' as const, message: 'health timed out' },
      }),
    });

    expect(signals).toContain('SIGTERM');
    expect(result).toMatchObject({ success: true, data: { status: 'stopped', pid: NO_SUCH_PID } });
    await expect(readFile(paths.pidPath, 'utf8')).rejects.toThrow();
  });
});

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'emdash-workspace-daemon-stop-'));
  return join(dir, 'workspace.sock');
}
