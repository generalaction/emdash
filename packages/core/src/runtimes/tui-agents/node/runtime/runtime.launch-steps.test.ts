import { readFile } from 'node:fs/promises';
import { err, ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import type { AgentPluginHost } from '#services/agent-plugins/api/plugins';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/node';
import type { TuiAgentStartInput } from '../../api';
import type { PromptSpillResult } from './prompt-spill';
import { TuiAgentsRuntime } from './runtime';

// Every step of a launch that waits (building the command, writing the prompt file, planning the
// launch) ends in a result: a failure is reported as `spawn-failed` while the launch is current,
// and a launch deleted meanwhile reports nothing and leaves no session entry behind.

const WINDOWS_ENV = { Path: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
const POSIX_ENV = { PATH: '/usr/bin:/bin', SHELL: '/bin/bash', HOME: '/home/test' };

type Build = (context: { initialPrompt?: string }) => Promise<unknown>;

function createRuntime(
  platform: NodeJS.Platform,
  command: string,
  options: { build?: Build; spillPrompt?: (prompt: string) => Promise<PromptSpillResult> } = {}
) {
  const spawner = new FakePtySpawner();
  const defaultBuild: Build = (context) =>
    Promise.resolve(
      ok({
        command,
        args: ['--session', 'abc', ...(context.initialPrompt ? [context.initialPrompt] : [])],
        env: {},
      })
    );
  const buildPromptCommand = vi.fn((_id: string, context: { initialPrompt?: string }) =>
    (options.build ?? defaultBuild)(context)
  );
  const runtime = new TuiAgentsRuntime({
    agentHost: {
      homeDir: '/home/test',
      resolveTuiProvider: vi.fn(() => ({
        name: 'Test Agent',
        prompt: { kind: 'argv' },
        hooks: { kind: 'none' },
        buildCommand: () => ({ command: 'agent', args: [], env: {} }),
      })),
      get: vi.fn(() => ({ capabilities: { hooks: { kind: 'none' } }, behavior: {} })),
      buildPromptCommand,
    } as unknown as AgentPluginHost,
    env: async () => (platform === 'win32' ? WINDOWS_ENV : POSIX_ENV),
    exec: {
      root: '',
      supportsLocalSpawn: true,
      exec: vi.fn(() => Promise.resolve({ stdout: '', stderr: '' })),
      execStreaming: vi.fn(() => Promise.resolve({ exitCode: 0 })),
      dispose: vi.fn(),
    },
    intents: createMemorySessionIntentStore(),
    spawner,
    platform,
    fileExists: () => false,
    ...(options.spillPrompt ? { spillPrompt: options.spillPrompt } : {}),
    logger: noopLogger,
  });
  return { runtime, spawner, buildPromptCommand };
}

function input(platform: NodeJS.Platform, initialPrompt: string, shellSetup?: string) {
  return {
    conversationId: 'conversation-1',
    providerId: 'test',
    cwd: platform === 'win32' ? 'C:\\work' : '/work',
    sessionId: null,
    model: null,
    initialPrompt,
    cols: 120,
    rows: 30,
    ...(shellSetup ? { shellSetup } : {}),
  } satisfies TuiAgentStartInput;
}

function sessionEntry(runtime: TuiAgentsRuntime) {
  return peek(runtime.sessionsLiveModel.get(undefined)!.states.list)['conversation-1'];
}

/** The file named by the pointer the agent's command was last built with. */
async function pointedContents(buildPromptCommand: ReturnType<typeof vi.fn>) {
  const context = buildPromptCommand.mock.calls.at(-1)![1] as { initialPrompt: string };
  const file = /Read the file at (.+?) and complete the task/.exec(context.initialPrompt)?.[1];
  expect(file).toBeDefined();
  return readFile(file!, 'utf8');
}

describe('TuiAgentsRuntime with a first prompt containing a NUL character', () => {
  const short = 'a\0b';
  const long = 'a\0b '.repeat(5_000);

  it.each([
    ['a .cmd agent', 'C:\\npm\\agent.cmd', undefined, short],
    ['a .cmd agent', 'C:\\npm\\agent.cmd', undefined, long],
    ['a cmd shell setup', 'C:\\Tools\\agent.exe', 'set READY=1', short],
    ['a cmd shell setup', 'C:\\Tools\\agent.exe', 'set READY=1', long],
    ['a direct .exe', 'C:\\Tools\\agent.exe', undefined, long],
  ] as const)(
    'on Windows with %s, sends it through a file',
    async (_route, command, setup, prompt) => {
      const { runtime, spawner, buildPromptCommand } = createRuntime('win32', command);
      expect((await runtime.startSession(input('win32', prompt, setup))).success).toBe(true);
      expect(spawner.specs).toHaveLength(1);
      expect(await pointedContents(buildPromptCommand)).toBe(prompt);
      await runtime.dispose();
    }
  );

  it.each(['linux', 'darwin'] as const)(
    'on %s, sends a long one through a file and fails a short one on a shell setup line',
    async (platform) => {
      const first = createRuntime(platform, '/usr/bin/agent');
      const started = await first.runtime.startSession(input(platform, long, 'export READY=1'));
      expect(started.success).toBe(true);
      expect(await pointedContents(first.buildPromptCommand)).toBe(long);
      await first.runtime.dispose();

      const second = createRuntime(platform, '/usr/bin/agent');
      const failed = await second.runtime.startSession(input(platform, short, 'export READY=1'));
      expect(failed).toMatchObject({ success: false, error: { type: 'spawn-failed' } });
      expect(second.spawner.specs).toEqual([]);
      await second.runtime.dispose();
    }
  );
});

describe('TuiAgentsRuntime launch steps that fail', () => {
  it.each([
    ['the first command build', 0, 'build'],
    ['the second command build', 1, 'build'],
    ['the first launch plan', 0, 'plan'],
    ['the second launch plan', 1, 'plan'],
  ] as const)('on Windows, returns spawn-failed when %s throws', async (_step, index, kind) => {
    let builds = 0;
    const { runtime, spawner } = createRuntime('win32', 'C:\\npm\\agent.cmd', {
      build: (context) => {
        if (kind === 'build' && builds++ === index) return Promise.reject(new Error('crashed'));
        return Promise.resolve(
          ok({ command: 'C:\\npm\\agent.cmd', args: [context.initialPrompt!], env: {} })
        );
      },
    });
    const plan = runtime['spawnSpec'].bind(runtime);
    let plans = 0;
    runtime['spawnSpec'] = (...args: Parameters<typeof plan>) =>
      kind === 'plan' && plans++ === index ? Promise.reject(new Error('no shell')) : plan(...args);
    const result = await runtime.startSession(input('win32', 'say "hi"'));
    expect(result).toMatchObject({ success: false, error: { type: 'spawn-failed' } });
    expect(spawner.specs).toEqual([]);
    await runtime.dispose();
  });
});

describe('TuiAgentsRuntime command builds that return an error', () => {
  it.each([
    ['win32', 'C:\\npm\\agent.cmd', 1],
    ['win32', 'C:\\npm\\agent.cmd', 2],
    ['linux', '/usr/bin/agent', 1],
  ] as const)(
    'on %s, reports the error of build %i as spawn-failed',
    async (platform, command, failing) => {
      let builds = 0;
      const { runtime, spawner } = createRuntime(platform, command, {
        build: async (context) =>
          ++builds === failing
            ? err({ type: 'plugin-failed', detail: 'no binary' })
            : ok({ command, args: [context.initialPrompt!], env: {} }),
      });
      const result = await runtime.startSession(input(platform, 'say "hi"'));
      expect(result).toMatchObject({
        success: false,
        error: {
          type: 'spawn-failed',
          message: JSON.stringify({ type: 'plugin-failed', detail: 'no binary' }),
        },
      });
      expect(sessionEntry(runtime)).toMatchObject({ status: 'exited' });
      expect(spawner.specs).toEqual([]);
      await runtime.dispose();
    }
  );
});

describe('TuiAgentsRuntime launches deleted while a step waits', () => {
  type Step = 'build-1' | 'build-2' | 'spill' | 'plan-1' | 'plan-2';
  const steps: [NodeJS.Platform, Step, string][] = [
    ['win32', 'build-1', 'say "hi"'],
    ['win32', 'plan-1', 'say "hi"'],
    ['win32', 'spill', 'say "hi"'],
    ['win32', 'build-2', 'say "hi"'],
    ['win32', 'plan-2', 'say "hi"'],
    ['linux', 'spill', 'x'.repeat(20_000)],
    ['linux', 'build-1', 'x'.repeat(20_000)],
    ['linux', 'plan-1', 'x'.repeat(20_000)],
  ];
  const cases = steps.flatMap(([platform, step, prompt]) =>
    (['fails', 'succeeds'] as const).map((outcome) => [platform, step, outcome, prompt] as const)
  );

  it.each(cases)(
    'on %s, when %s %s after the delete, reports nothing, keeps no entry and goes no further',
    async (platform, step, outcome, prompt) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const hold = async () => {
        entered();
        await gate;
      };
      let builds = 0;
      let deleted = false;
      const after: string[] = [];
      const note = (name: string) => {
        if (deleted) after.push(name);
      };
      const command = platform === 'win32' ? 'C:\\npm\\agent.cmd' : '/usr/bin/agent';
      const { runtime, spawner } = createRuntime(platform, command, {
        // A held step that then fails would show a report as a session entry; one that succeeds
        // would show any further step.
        build: async (context) => {
          builds += 1;
          note(`build-${builds}`);
          if (step === `build-${builds}`) {
            await hold();
            if (outcome === 'fails') return err({ type: 'plugin-failed' });
          }
          return ok({ command, args: [context.initialPrompt!], env: {} });
        },
        spillPrompt: async (text) => {
          note('spill');
          if (step === 'spill') {
            await hold();
            if (outcome === 'fails') {
              return {
                prompt: text,
                spilled: false,
                refused: true,
                cleanup: async () => undefined,
              };
            }
          }
          return {
            prompt: 'Read the file at C:/t/task-context.md and complete the task',
            spilled: true,
            cleanup: async () => undefined,
          };
        },
      });
      const plan = runtime['spawnSpec'].bind(runtime);
      let plans = 0;
      runtime['spawnSpec'] = async (...args: Parameters<typeof plan>) => {
        plans += 1;
        note(`plan-${plans}`);
        if (step === `plan-${plans}`) {
          await hold();
          if (outcome === 'fails') throw new Error('no shell');
        }
        return plan(...args);
      };

      const starting = runtime.startSession(input(platform, prompt));
      await waiting;
      await runtime.deleteSession('conversation-1');
      deleted = true;
      release();
      const result = await starting;

      expect(result.success).toBe(false);
      expect(spawner.specs).toEqual([]);
      expect(sessionEntry(runtime)).toBeUndefined();
      expect(after).toEqual([]);
      await runtime.dispose();
    }
  );
});
