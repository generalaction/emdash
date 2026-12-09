import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { resolveLocalPtySpawn } from '#services/pty/api';
import { NodePtySpawner } from './node-pty-spawner';

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock('node-pty', () => ({
  spawn: spawnMock,
}));

describe('NodePtySpawner', () => {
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

    const spawned = await new NodePtySpawner().spawn({
      invocation: { kind: 'argv', executable: 'agent', argv: ['--login'] },
      cwd: '/tmp',
      env: { PATH: '/usr/bin' },
      cols: 80,
      rows: 24,
    });

    expect(spawnMock).toHaveBeenCalledWith('agent', ['--login'], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: '/tmp',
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
      cwd: 'C:\\workspace',
      env: { PATH: 'C:\\Windows\\System32' },
      cols: 80,
      rows: 24,
    });

    expect(spawnMock).toHaveBeenLastCalledWith(
      'C:\\Windows\\System32\\cmd.exe',
      '/d /s /c ""C:\\Program Files\\npm\\pi.cmd" "hello world" "embedded^"quote""',
      expect.objectContaining({ cwd: 'C:\\workspace' })
    );
  });

  async function spawnWindows(pid = 0) {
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
      cwd: 'C:\\workspace',
      env: { PATH: 'C:\\Windows\\System32' },
      cols: 80,
      rows: 24,
    });
    const onExit = vi.fn();
    spawned.onExit(onExit);
    return { spawned, proc, taskkill, onExit };
  }

  it('reports a synchronous Windows executable preflight failure', async () => {
    spawnMock.mockImplementationOnce(() => {
      throw new Error('File not found: missing.exe');
    });
    await expect(spawnWindows()).rejects.toThrow(
      'Failed to spawn PTY: File not found: missing.exe'
    );
  });

  it.each([4321, 0])('uses the connected PID for taskkill (initial PID %i)', async (initial) => {
    const { spawned, proc, taskkill } = await spawnWindows(initial);
    expect(spawned.getPid?.()).toBe(initial);
    proc.pid = 4321;
    spawned.kill();
    await vi.waitFor(() => expect(proc.kill).toHaveBeenCalledOnce());

    expect(taskkill).toHaveBeenCalledWith(['/PID', '4321', '/T']);
    expect(taskkill).toHaveBeenCalledBefore(proc.kill);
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

  it.each([2, -1])(
    'forwards a Windows connect failure (%i) and cancels a pending close',
    async (code) => {
      const { spawned, proc, taskkill, onExit } = await spawnWindows();
      spawned.kill();
      proc.emit('exit', code);
      expect(onExit).toHaveBeenCalledExactlyOnceWith({ exitCode: code, signal: null });
      expect(proc.listenerCount('ready_datapipe')).toBe(0);
      expect(taskkill).not.toHaveBeenCalled();
      expect(proc.kill).not.toHaveBeenCalled();
    }
  );
});
