import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createChildProcessTreeTerminator,
  ProcessTreeTerminator,
  type ProcessTreeTarget,
} from './process-tree-terminator';

describe('ProcessTreeTerminator', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses direct taskkill argv and force-escalates a live Windows tree', async () => {
    const target = fakeTarget(4321);
    const taskkill = vi.fn(async () => {});
    const terminator = new ProcessTreeTerminator(target, {
      platform: 'win32',
      graceMs: 0,
      taskkill,
    });

    await terminator.terminate();

    expect(taskkill).toHaveBeenNthCalledWith(1, ['/PID', '4321', '/T']);
    expect(taskkill).toHaveBeenNthCalledWith(2, ['/PID', '4321', '/T', '/F']);
    expect(target.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(target.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');
  });

  it('forces a Windows tree that refuses to end before killing its root', async () => {
    const calls: string[] = [];
    const target = { ...fakeTarget(4321), kill: () => void calls.push('kill root') };
    const taskkill = async (args: string[]) => {
      calls.push(args.join(' '));
      if (!args.includes('/F')) throw new Error('could not be terminated');
    };

    await new ProcessTreeTerminator(target, {
      platform: 'win32',
      graceMs: 0,
      forceRefused: true,
      taskkill,
    }).terminate();

    expect(calls.slice(0, 3)).toEqual(['/PID 4321 /T', '/PID 4321 /T /F', 'kill root']);
  });

  it('does not address a Windows PID again after the original child exits', async () => {
    let exited = false;
    const target = fakeTarget(4321, () => exited);
    const taskkill = vi.fn(async () => {
      exited = true;
    });
    const terminator = new ProcessTreeTerminator(target, {
      platform: 'win32',
      graceMs: 0,
      taskkill,
    });

    await terminator.terminate();

    expect(taskkill).toHaveBeenCalledOnce();
    expect(taskkill).toHaveBeenCalledWith(['/PID', '4321', '/T']);
  });

  it('is idempotent when termination is requested repeatedly', async () => {
    const target = fakeTarget(4321);
    const taskkill = vi.fn(async () => {});
    const terminator = new ProcessTreeTerminator(target, {
      platform: 'win32',
      graceMs: 0,
      taskkill,
    });

    const first = terminator.terminate();
    const second = terminator.terminate('SIGKILL');
    await Promise.all([first, second]);

    expect(first).toBe(second);
    expect(taskkill).toHaveBeenCalledTimes(2);
  });

  it('does nothing after the owned process has naturally exited', async () => {
    const target = fakeTarget(4321, () => true);
    const taskkill = vi.fn(async () => {});
    const terminator = new ProcessTreeTerminator(target, {
      platform: 'win32',
      taskkill,
    });

    await terminator.terminate();

    expect(taskkill).not.toHaveBeenCalled();
    expect(target.kill).not.toHaveBeenCalled();
  });

  it('signals a detached POSIX process group before the child handle', async () => {
    const target = fakeTarget(4321);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) throw new Error('not running');
      return true;
    });
    const terminator = new ProcessTreeTerminator(target, {
      platform: 'linux',
      processGroup: true,
      graceMs: 0,
    });

    await terminator.terminate();

    expect(process.kill).toHaveBeenNthCalledWith(1, -4321, 'SIGTERM');
    expect(target.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it.runIf(process.platform === 'win32')(
    'ends the programs a real cmd wrapper started',
    { timeout: 20_000 },
    async () => {
      const leaf = 'console.log(process.pid); setInterval(() => {}, 1000)';
      const child = spawn('cmd.exe', ['/d', '/c', `node -e "${leaf}"`], {
        windowsVerbatimArguments: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const [output] = await once(child.stdout, 'data');
      const pid = Number(String(output));

      onTestFinished(() => {
        try {
          process.kill(pid);
        } catch {
          // Already ended, as it should be.
        }
      });

      await createChildProcessTreeTerminator(child).terminate();

      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), 5_000);
    }
  );
});

function fakeTarget(pid: number, isExited: () => boolean = () => false): ProcessTreeTarget {
  return {
    pid,
    isExited,
    kill: vi.fn(),
  };
}
