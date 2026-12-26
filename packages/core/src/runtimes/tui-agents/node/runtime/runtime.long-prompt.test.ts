import { describe, expect, it } from 'vitest';
import type { TuiAgentStartInput } from '../../api';
import { createRuntime, pointedContents } from '../testing/runtime';

// A first prompt too long for a command line reaches the agent through a file on every platform,
// whatever the launch route, and the launch is planned once for it.

function input(
  initialPrompt: string,
  options: { shellSetup?: string; tmux?: boolean; cwd?: string } = {}
): TuiAgentStartInput {
  return {
    conversationId: 'conversation-1',
    providerId: 'test',
    cwd: options.cwd ?? '/work',
    sessionId: null,
    model: null,
    initialPrompt,
    cols: 120,
    rows: 30,
    ...(options.shellSetup ? { shellSetup: options.shellSetup } : {}),
    ...(options.tmux ? { tmux: { identity: 'tmux-identity-1' } } : {}),
  };
}

const POSIX_ENV = { PATH: '/usr/bin:/bin', SHELL: '/bin/bash', HOME: '/home/test' };
const LONG = 'abc def '.repeat(17_500); // 140,000 bytes

describe('TuiAgentsRuntime with a first prompt longer than a command line takes', () => {
  it.each([
    ['linux', 'a direct launch', undefined],
    ['linux', 'a shell setup', 'export READY=1'],
    ['darwin', 'a direct launch', undefined],
    ['darwin', 'a shell setup', 'export READY=1'],
  ] as const)(
    'on %s with %s, sends a 140,000-byte prompt through a file',
    async (platform, _route, shellSetup) => {
      const { runtime, spawner, buildPromptCommand } = createRuntime({
        platform,
        env: POSIX_ENV,
        command: '/usr/bin/agent',
      });
      const result = await runtime.startSession(input(LONG, { shellSetup }));
      expect(result.success).toBe(true);
      expect(spawner.specs).toHaveLength(1);
      expect(buildPromptCommand).toHaveBeenCalledTimes(1);
      expect(await pointedContents(buildPromptCommand)).toBe(LONG);
      await runtime.dispose();
    }
  );

  it.each(['linux', 'darwin'] as const)(
    'on %s, looks the tmux session up once when the prompt goes to a file',
    async (platform) => {
      const { runtime, exec } = createRuntime({
        platform,
        env: POSIX_ENV,
        command: '/usr/bin/agent',
      });
      const result = await runtime.startSession(input(LONG, { tmux: true }));
      expect(result.success).toBe(true);
      const lookups = exec.mock.calls.filter((call) =>
        JSON.stringify(call).includes('list-sessions')
      );
      expect(lookups).toHaveLength(1);
      await runtime.dispose();
    }
  );

  it('on Windows, sends a 10,000-character plain prompt to a .cmd agent through a file', async () => {
    const prompt = 'Fix the login form '.repeat(527).slice(0, 10_000);
    const { runtime, spawner, buildPromptCommand } = createRuntime({
      platform: 'win32',
      env: { Path: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      command: 'C:\\npm\\agent.cmd',
    });
    const result = await runtime.startSession(input(prompt, { cwd: 'C:\\work' }));
    expect(result.success).toBe(true);
    const invocation = spawner.specs.at(-1)!.invocation;
    expect(invocation.kind).toBe('windows-command-line');
    const line = invocation.kind === 'windows-command-line' ? invocation.rawArguments : '';
    expect(line.length).toBeLessThan(8_191);
    expect(await pointedContents(buildPromptCommand)).toBe(prompt);
    await runtime.dispose();
  });

  it.each([
    ['a direct .exe', 'C:\\Tools\\agent.exe', undefined],
    ['a cmd shell setup', 'C:\\Tools\\agent.exe', 'set READY=1'],
    ['a .cmd agent', 'C:\\npm\\agent.cmd', undefined],
  ] as const)(
    'on Windows with %s, sends a 140,000-byte prompt through a file',
    async (_route, command, shellSetup) => {
      const { runtime, spawner, buildPromptCommand } = createRuntime({
        platform: 'win32',
        env: { Path: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        command,
      });
      const result = await runtime.startSession(input(LONG, { cwd: 'C:\\work', shellSetup }));
      expect(result.success).toBe(true);
      expect(spawner.specs).toHaveLength(1);
      expect(await pointedContents(buildPromptCommand)).toBe(LONG);
      await runtime.dispose();
    }
  );

  it('off Windows, starts nothing when the prompt step refuses', async () => {
    const { runtime, spawner } = createRuntime({
      platform: 'linux',
      env: POSIX_ENV,
      command: '/usr/bin/agent',
      spillPrompt: async (prompt) => ({
        prompt,
        spilled: false,
        refused: true,
        cleanup: async () => undefined,
      }),
    });
    const result = await runtime.startSession(input(LONG));
    expect(result).toMatchObject({ success: false, error: { type: 'spawn-failed' } });
    expect(spawner.specs).toEqual([]);
    await runtime.dispose();
  });

  it('on Windows, writes a long prompt to one file for a .cmd agent', async () => {
    const written: string[] = [];
    const { runtime, spawner } = createRuntime({
      platform: 'win32',
      env: { Path: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      command: 'C:\\npm\\agent.cmd',
      spillPrompt: async (prompt) => {
        written.push(prompt);
        return {
          prompt: 'Read the file at C:/t/task-context.md and complete the task',
          spilled: true,
          cleanup: async () => undefined,
        };
      },
    });
    const result = await runtime.startSession(input(LONG, { cwd: 'C:\\work' }));
    expect(result.success).toBe(true);
    expect(written).toEqual([LONG]);
    expect(spawner.specs).toHaveLength(1);
    await runtime.dispose();
  });

  it.each(['linux', 'darwin'] as const)(
    'on %s, keeps a short prompt with any characters on the command line',
    async (platform) => {
      const prompt = 'say "hi", use 100% & R&D; done!';
      const { runtime, buildPromptCommand } = createRuntime({
        platform,
        env: POSIX_ENV,
        command: '/usr/bin/agent',
      });
      expect((await runtime.startSession(input(prompt))).success).toBe(true);
      expect(buildPromptCommand.mock.calls.at(-1)![1].initialPrompt).toBe(prompt);
      await runtime.dispose();
    }
  );
});
