import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ChildAcpProcessHost } from './child-process-host';

const PROGRAM = 'console.log(process.pid); setInterval(() => {}, 1000)';

function runInCmd(commandLine: string) {
  return new ChildAcpProcessHost().spawnTerminal({
    command: { kind: 'shell-line', commandLine },
    cwd: tmpdir(),
    env: Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => !!entry[1])
    ),
  });
}

describe.runIf(process.platform === 'win32')('a command an agent runs in cmd', () => {
  it('ends with its programs when it is killed', { timeout: 20_000 }, async () => {
    const terminal = await runInCmd(`node -e "${PROGRAM}"`);
    const exit = new Promise((resolve) => terminal.onExit(resolve));
    const [output] = await once(terminal.stdout, 'data');
    const pid = Number(String(output));
    onTestFinished(() => {
      try {
        process.kill(pid);
      } catch {
        // Already ended, as it should be.
      }
    });

    await terminal.kill('SIGTERM');

    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'), 5_000);
    await expect(exit).resolves.toEqual({ exitCode: null, signal: 'SIGTERM' });
    expect(terminal.exitCode).toBeNull();
  });

  it('keeps its own exit code when it failed before the kill', { timeout: 20_000 }, async () => {
    // The program that stays keeps the output open, so the exit is reported only later.
    const terminal = await runInCmd('start /b ping -n 4 127.0.0.1 & exit 1');
    const exit = new Promise((resolve) => terminal.onExit(resolve));
    await once(terminal.stdout, 'data');
    await delay(1_000);

    await terminal.kill('SIGTERM');

    await expect(exit).resolves.toEqual({ exitCode: 1, signal: null });
    expect(terminal.exitCode).toBe(1);
  });
});
