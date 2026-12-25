import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const spawnMock = vi.fn();
const existsSyncMock = vi.fn();
const userInfoMock = vi.fn();

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

vi.mock('node:fs', () => ({
  existsSync: existsSyncMock,
}));

vi.mock('node:os', () => ({
  default: {
    userInfo: userInfoMock,
  },
}));

const { captureShellEnv, parseEnvOutput, resolveLoginShell } = await import('./capture');

class FakeChild extends EventEmitter {
  readonly stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  readonly pid = process.pid;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill = vi.fn();
}

function childResult(
  result: { stdout?: string; stderr?: string; status?: number | null; signal?: NodeJS.Signals },
  error?: Error
): FakeChild {
  const child = new FakeChild();
  queueMicrotask(() => {
    if (result.stdout) child.stdout.emit('data', result.stdout);
    if (result.stderr) child.stderr.emit('data', result.stderr);
    if (error) child.emit('error', error);
    child.signalCode = result.signal ?? null;
    child.exitCode = result.status ?? null;
    child.emit('close', result.status ?? null, result.signal ?? null);
  });
  return child;
}

describe('parseEnvOutput', () => {
  it('parses shell env output and ignores invalid keys', () => {
    expect(parseEnvOutput('PATH=/usr/bin\nBAD-KEY=value\nFOO=a=b\n')).toEqual({
      PATH: '/usr/bin',
      FOO: 'a=b',
    });
  });
});

describe('resolveLoginShell', () => {
  it('falls back from SHELL to the account shell', () => {
    userInfoMock.mockReturnValueOnce({ shell: '/bin/fish' });
    existsSyncMock.mockImplementation((candidate) => candidate === '/bin/fish');

    expect(resolveLoginShell({ SHELL: '/missing' })).toBe('/bin/fish');
  });
});

describe('captureShellEnv', () => {
  // 73f2dc73b3, call-options half: the login-shell probe runs detached with stdin ignored, so
  // an interactive shell cannot take the terminal's job control (Ctrl+C stopped reaching the
  // dev server). The options' runtime effect on job control is not tested (spawnSync is mocked).
  it('captures login-shell env with guard variables', async () => {
    userInfoMock.mockReturnValueOnce({ shell: '/bin/bash' });
    existsSyncMock.mockReturnValue(true);
    spawnMock.mockReturnValueOnce(
      childResult({
        status: 0,
        stdout:
          'PATH=/usr/local/bin:/usr/bin\nFOO=bar\nDISABLE_AUTO_UPDATE=true\n' +
          'ZSH_TMUX_AUTOSTART=false\nZSH_TMUX_AUTOSTARTED=true\n',
      })
    );

    const result = await captureShellEnv({
      baseEnv: { SHELL: '/bin/bash', PATH: '/usr/bin' },
      now: () => 123,
    });

    expect(result).toEqual({
      success: true,
      data: {
        env: { PATH: '/usr/local/bin:/usr/bin', FOO: 'bar' },
        source: 'login-shell',
        capturedAt: 123,
      },
    });
    expect(spawnMock).toHaveBeenCalledWith(
      '/bin/bash',
      ['-ilc', "printf '\\0__EMDASH_SHELL_ENV__\\0'; env -0 || env"],
      expect.objectContaining({
        detached: true,
        env: expect.objectContaining({
          DISABLE_AUTO_UPDATE: 'true',
          ZSH_TMUX_AUTOSTART: 'false',
          ZSH_TMUX_AUTOSTARTED: 'true',
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    );
  });

  it('reads plain env output when env does not support -0', async () => {
    userInfoMock.mockReturnValueOnce({ shell: '/bin/bash' });
    existsSyncMock.mockReturnValue(true);
    spawnMock.mockReturnValueOnce(
      childResult({
        status: 0,
        stderr: 'env: illegal option -- 0',
        stdout: 'Welcome\0\n\0__EMDASH_SHELL_ENV__\0PATH=/usr/bin\nFOO=bar\n',
      })
    );

    const result = await captureShellEnv({ baseEnv: { SHELL: '/bin/bash' } });

    expect(result.success && result.data.env).toEqual({ PATH: '/usr/bin', FOO: 'bar' });
  });

  it('does not block the event loop while capturing', async () => {
    userInfoMock.mockReturnValueOnce({ shell: '/bin/bash' });
    existsSyncMock.mockReturnValue(true);
    const child = new FakeChild();
    spawnMock.mockReturnValueOnce(child);
    const timer = vi.fn();
    setTimeout(timer, 0);
    setTimeout(() => {
      child.exitCode = 0;
      child.stdout.emit('data', 'MARKER\0PATH=/usr/bin\0');
      child.emit('close', 0, null);
    }, 10);

    const result = await captureShellEnv({ baseEnv: { SHELL: '/bin/bash' } });

    expect(result.success).toBe(true);
    expect(timer).toHaveBeenCalled();
  });

  it('returns a capture error when the shell is killed by a signal', async () => {
    userInfoMock.mockReturnValueOnce({ shell: '/bin/bash' });
    existsSyncMock.mockReturnValue(true);
    spawnMock.mockReturnValueOnce(childResult({ status: null, signal: 'SIGTERM' }));

    const result = await captureShellEnv({ baseEnv: { SHELL: '/bin/bash' } });

    expect(result).toEqual({
      success: false,
      error: { type: 'capture-failed', shell: '/bin/bash', message: 'killed by SIGTERM' },
    });
  });

  it('returns a capture error when the shell exits non-zero', async () => {
    userInfoMock.mockReturnValueOnce({ shell: '/bin/bash' });
    existsSyncMock.mockReturnValue(true);
    spawnMock.mockReturnValueOnce(childResult({ status: 2, stderr: 'broken rc file' }));

    const result = await captureShellEnv({ baseEnv: { SHELL: '/bin/bash' } });

    expect(result).toEqual({
      success: false,
      error: {
        type: 'capture-failed',
        shell: '/bin/bash',
        message: 'broken rc file',
      },
    });
  });

  // 99d73613b6: a probe whose spawn failed (timeout, ENOENT) has `error` set and
  // `status: null`; it was taken as an empty successful capture.
  it.each([
    ['timeout', Object.assign(new Error('spawnSync /bin/bash ETIMEDOUT'), { code: 'ETIMEDOUT' })],
    ['missing shell', Object.assign(new Error('spawnSync /bin/bash ENOENT'), { code: 'ENOENT' })],
  ])('returns a capture error when the probe fails to run (%s)', async (_label, error) => {
    userInfoMock.mockReturnValueOnce({ shell: '/bin/bash' });
    existsSyncMock.mockReturnValue(true);
    spawnMock.mockReturnValueOnce(childResult({ status: null, signal: 'SIGTERM' }, error));

    const result = await captureShellEnv({ baseEnv: { SHELL: '/bin/bash' } });

    expect(result).toEqual({
      success: false,
      error: { type: 'capture-failed', shell: '/bin/bash', message: error.message },
    });
  });
});
