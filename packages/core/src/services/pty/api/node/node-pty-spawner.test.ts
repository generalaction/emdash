import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLocalPtySpawn } from '#services/pty/api';
import { NodePtySpawner } from './node-pty-spawner';

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock('node-pty', () => ({
  spawn: spawnMock,
}));

describe('NodePtySpawner', () => {
  afterEach(() => vi.restoreAllMocks());

  it('lazy-loads node-pty and adapts the spawned process', async () => {
    const proc = {
      pid: 123,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(),
      onExit: vi.fn(),
    };
    spawnMock.mockReturnValue(proc);

    const spawned = await new NodePtySpawner({ platform: 'linux' }).spawn({
      invocation: { kind: 'argv', executable: 'agent', argv: ['--login'] },
      cwd: '/missing-worktree',
      env: { PATH: '/usr/bin' },
      cols: 80,
      rows: 24,
    });

    expect(spawnMock).toHaveBeenCalledWith('agent', ['--login'], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: '/missing-worktree',
      env: { PATH: '/usr/bin' },
    });
    spawned.write('input');
    spawned.resize(100, 30);
    expect(proc.write).toHaveBeenCalledWith('input');
    expect(proc.resize).toHaveBeenCalledWith(100, 30);
  });

  it('passes a preformatted Windows command line to node-pty without argv serialization', async () => {
    const proc = {
      pid: 123,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(),
      onExit: vi.fn(),
    };
    spawnMock.mockReturnValue(proc);
    const shim = 'C:\\Program Files\\npm\\pi.cmd';
    const resolved = resolveLocalPtySpawn({
      platform: 'win32',
      env: {
        PATH: 'C:\\Program Files\\npm',
        PATHEXT: '.EXE;.cmd',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      },
      intent: {
        kind: 'run-command',
        cwd: 'C:\\workspace',
        command: {
          kind: 'argv',
          command: 'pi',
          args: ['hello world', 'embedded"quote'],
        },
      },
      fileExists: (candidate) => candidate.toLowerCase() === shim.toLowerCase(),
    });

    await new NodePtySpawner({ platform: 'win32' }).spawn({
      invocation: resolved.invocation,
      cwd: process.cwd(),
      env: { PATH: 'C:\\Windows\\System32' },
      cols: 80,
      rows: 24,
    });

    expect(spawnMock).toHaveBeenLastCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      '/e:ON /v:OFF /d /c ""C:\\Program Files\\npm\\pi.cmd" "hello world" "embedded""quote""',
      expect.objectContaining({ cwd: process.cwd() })
    );
  });

  async function spawnWindows(pid = 0, cwd = process.cwd()) {
    const proc = Object.assign(new EventEmitter(), {
      pid,
      kill: vi.fn(),
      onExit: (handler: (info: { exitCode: number }) => void): void => {
        proc.on('exit', (exitCode: number) => handler({ exitCode }));
      },
    });
    spawnMock.mockReturnValue(proc);
    const taskkill = vi.fn(async () => {
      proc.emit('exit', 1);
    });
    const spawned = await new NodePtySpawner({ platform: 'win32', taskkill }).spawn({
      invocation: { kind: 'argv', executable: 'agent.cmd', argv: [] },
      cwd,
      env: { PATH: 'C:\\Windows\\System32' },
      cols: 80,
      rows: 24,
    });
    const onExit = vi.fn();
    spawned.onExit(onExit);
    return { spawned, proc, taskkill, onExit };
  }

  it.each([new URL('./deleted-worktree', import.meta.url), new URL(import.meta.url)])(
    'rejects a missing directory or file before starting ConPTY: %s',
    async (url) => {
      const cwd = fileURLToPath(url);
      spawnMock.mockClear();
      await expect(spawnWindows(0, cwd)).rejects.toThrow(
        `Failed to spawn PTY: Working directory does not exist or is not a directory: ${cwd}`
      );
      expect(spawnMock).not.toHaveBeenCalled();
    }
  );

  it('reports a synchronous Windows executable preflight failure', async () => {
    spawnMock.mockImplementationOnce(() => {
      throw new Error('File not found: missing.exe');
    });
    await expect(spawnWindows()).rejects.toThrow(
      'Failed to spawn PTY: File not found: missing.exe'
    );
  });

  it.each([4321, 0])('uses the connected PID for taskkill (initial PID %i)', async (initial) => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const { spawned, proc, taskkill } = await spawnWindows(initial);
    expect(spawned.getPid?.()).toBe(initial);
    proc.pid = 4321;
    spawned.kill();
    await vi.waitFor(() => expect(proc.kill).toHaveBeenCalledOnce());

    expect(taskkill).toHaveBeenCalledWith(['/PID', '4321', '/T']);
    expect(taskkill).toHaveBeenCalledBefore(proc.kill);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('closes the console of programs that refuse taskkill before forcing them', async () => {
    const { spawned, proc, taskkill } = await spawnWindows(4321);
    taskkill.mockRejectedValueOnce(new Error('could not be terminated'));
    proc.kill.mockImplementation(() => proc.emit('exit', 0));

    spawned.kill();

    await vi.waitFor(() => expect(proc.kill).toHaveBeenCalledOnce());
    expect(taskkill).toHaveBeenCalledExactlyOnceWith(['/PID', '4321', '/T']);
  });

  it('guards the installed node-pty contracts for a late Windows worker and early close', () => {
    // On upgrade, recheck how a silent child's PID becomes available and update the
    // adapter's early-close listener before updating this test. No native Windows host needed.
    const source = (name: string) =>
      readFileSync(new URL(import.meta.resolve(`node-pty/lib/${name}.js`)), 'utf8');
    const agent = source('windowsPtyAgent');
    // beta.15–19 abort here instead. Re-run the loaded Windows burst test on upgrade.
    expect(agent).toMatch(
      /setTimeout\(function \(\) \{\s*if \(_this\._pendingPtyInfo\) \{[^}]*_this\._completePtyConnection\(\);\s*\}\s*\}, 5000\)/
    );
    expect(agent).toMatch(
      /_conoutSocketWorker\.onReady\(function \(\) \{[^}]*connectSocket\(_this\._outSocket\);[^}]*_this\._completePtyConnection\(\)/
    );
    expect(agent).toMatch(
      /var connect = conptyNative\.connect\([^\n]*\n\s*this\._innerPid = connect\.pid/
    );
    expect(agent).toMatch(/_outSocket\.on\('connect', [^}]*_outSocket\.emit\('ready_datapipe'\)/);
    const terminal = source('windowsTerminal');
    expect(terminal).toContain('_this._socket = _this._agent.outSocket');
    expect(terminal).toMatch(
      /_socket\.on\('ready_datapipe', function \(\) \{[^{}]*_pid = _this\._agent\.innerPid/
    );
    expect(source('terminal')).toMatch(
      /prototype\.once = function \(eventName, listener\) \{\s*this\._socket\.once\(eventName, listener\)/
    );
  });

  it('closes a silent Windows process as soon as its PID arrives', async () => {
    const { spawned, proc, taskkill } = await spawnWindows();
    spawned.kill();
    spawned.kill();
    expect(taskkill).not.toHaveBeenCalled();
    expect(proc.kill).not.toHaveBeenCalled();
    expect(proc.listenerCount('ready_datapipe')).toBe(1);

    proc.pid = 4321;
    proc.emit('ready_datapipe');
    await vi.waitFor(() => expect(proc.kill).toHaveBeenCalledOnce());
    expect(taskkill).toHaveBeenCalledExactlyOnceWith(['/PID', '4321', '/T']);
    expect(taskkill).toHaveBeenCalledBefore(proc.kill);
  });

  it.each([
    [193, false],
    [2, true],
    [-1, true],
  ] as const)(
    'reports a Windows connect failure once (code %i, pending close %s)',
    async (code, closing) => {
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const { spawned, proc, taskkill, onExit } = await spawnWindows();
      spawned.onExit(vi.fn());
      if (closing) spawned.kill();
      proc.emit('exit', code);
      expect(stderr).toHaveBeenCalledExactlyOnceWith(
        `node-pty: Windows PTY exited before publishing a PID (exit code ${code})\n`
      );
      expect(onExit).toHaveBeenCalledExactlyOnceWith({ exitCode: code, signal: null });
      expect(proc.listenerCount('ready_datapipe')).toBe(0);
      expect(taskkill).not.toHaveBeenCalled();
      expect(proc.kill).not.toHaveBeenCalled();
    }
  );
});
