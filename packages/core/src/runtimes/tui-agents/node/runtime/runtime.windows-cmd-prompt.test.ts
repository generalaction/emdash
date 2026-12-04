import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { passesThroughCmd } from '#primitives/exec/api';
import type { AgentPluginHost } from '#services/agent-plugins/api/plugins';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/node';
import type { TuiAgentStartInput } from '../../api';
import { isCmdPlain } from './prompt-spill';
import { TuiAgentsRuntime } from './runtime';

// Each run starts the runtime or writes a file, so the timeout follows the run count.
const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

// On Windows, cmd.exe reads the agent's command line when a cmd shell setup runs first or when the
// agent is a .cmd or .bat program. The first prompt then reaches the agent exactly as written: on
// the line when it is plain, otherwise through a file that a plain pointer on the line names.

function createRuntime(
  platform: NodeJS.Platform,
  userEnv: NodeJS.ProcessEnv,
  command = 'C:\\Tools\\agent.exe'
) {
  const spawner = new FakePtySpawner();
  const agentHost = {
    homeDir: 'C:\\Users\\test',
    resolveTuiProvider: vi.fn(() => ({
      name: 'Test Agent',
      prompt: { kind: 'argv' },
      hooks: { kind: 'none' },
      buildCommand: () => ({ command: 'agent', args: [], env: {} }),
    })),
    get: vi.fn(() => ({ capabilities: { hooks: { kind: 'none' } }, behavior: {} })),
    buildPromptCommand: vi.fn((_id: string, context: { initialPrompt?: string }) =>
      Promise.resolve(
        ok({
          command,
          args: ['--session', 'abc', ...(context.initialPrompt ? [context.initialPrompt] : [])],
          env: {},
        })
      )
    ),
  } as unknown as AgentPluginHost;
  const runtime = new TuiAgentsRuntime({
    agentHost,
    env: async () => userEnv,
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
    logger: noopLogger,
  });
  return { runtime, spawner, agentHost };
}

const CMD_ENV = { Path: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };

function input(initialPrompt: string, shellSetup?: string): TuiAgentStartInput {
  return {
    conversationId: 'conversation-1',
    providerId: 'test',
    cwd: 'C:\\work\\R&D 100%',
    sessionId: null,
    model: null,
    initialPrompt,
    cols: 120,
    rows: 30,
    ...(shellSetup ? { shellSetup } : {}),
  };
}

async function launchedLine(prompt: string, shellSetup?: string, env = CMD_ENV, command?: string) {
  const { runtime, spawner } = createRuntime('win32', env, command);
  const result = await runtime.startSession(input(prompt, shellSetup));
  expect(result.success).toBe(true);
  const spec = spawner.specs.at(-1)!;
  return { spec, runtime };
}

describe('TuiAgentsRuntime on Windows with a shell setup', () => {
  it('puts a plain prompt on the cmd.exe line', async () => {
    const { spec, runtime } = await launchedLine('Fix the login form.', 'set READY=1');
    expect(spec.invocation).toMatchObject({ kind: 'windows-command-line' });
    const line =
      spec.invocation.kind === 'windows-command-line' ? spec.invocation.rawArguments : '';
    expect(line).toContain('"Fix the login form."');
    await runtime.dispose();
  });

  it.each([
    ['a prompt containing percent signs', 'use 100% of 50%'],
    ['a prompt containing double quotes and carets', 'say "hi" ^ there'],
    ['a prompt containing exclamation marks', 'use !x! now'],
    ['a prompt containing a line break', 'first\necho second'],
    ['a prompt containing letters beyond ASCII and an emoji', 'café 🎉'],
  ])('passes %s through a file, exactly', async (_name, prompt) => {
    const { spec, runtime } = await launchedLine(prompt, 'set READY=1');
    const line =
      spec.invocation.kind === 'windows-command-line' ? spec.invocation.rawArguments : '';
    expect(line).not.toContain(prompt);
    const file = /Read the file at (\S+) and/.exec(line)?.[1];
    expect(file).toBeDefined();
    expect(await readFile(file!, 'utf8')).toBe(prompt);
    await runtime.dispose();
  });

  it('refuses to start, sending nothing, when no plain folder can hold the prompt file', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-roots-'));
    const saved = { TMPDIR: process.env.TMPDIR, SystemRoot: process.env.SystemRoot };
    try {
      await mkdir(join(base, 'Jörg'));
      process.env.TMPDIR = join(base, 'Jörg');
      delete process.env.SystemRoot;
      const { runtime, spawner } = createRuntime('win32', CMD_ENV);
      const result = await runtime.startSession(input('say "hi"', 'set READY=1'));
      expect(result).toMatchObject({ success: false, error: { type: 'spawn-failed' } });
      expect(spawner.specs).toEqual([]);
      await runtime.dispose();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(base, { recursive: true, force: true });
    }
  });

  it('keeps the cwd off the cmd.exe line', async () => {
    const { spec, runtime } = await launchedLine('Fix it.', 'set READY=1');
    const line =
      spec.invocation.kind === 'windows-command-line' ? spec.invocation.rawArguments : '';
    expect(line).not.toContain('R&D');
    expect(spec.cwd).toBe('C:\\work\\R&D 100%');
    await runtime.dispose();
  });

  it('passes any prompt directly when no shell setup runs first', async () => {
    const prompt = 'use 100% of 50% and "quotes"\nline two';
    const { spec, runtime } = await launchedLine(prompt);
    expect(spec.invocation).toMatchObject({ kind: 'argv', argv: ['--session', 'abc', prompt] });
    await runtime.dispose();
  });

  it('passes any prompt directly when the shell setup runs in PowerShell', async () => {
    const prompt = 'use 100% of 50% and "quotes"';
    const { spec, runtime } = await launchedLine(prompt, '$env:READY = 1', {
      Path: 'C:\\Tools',
      ComSpec: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    });
    expect(JSON.stringify(spec.invocation)).toContain(JSON.stringify(prompt).slice(1, -1));
    await runtime.dispose();
  });
});

describe('TuiAgentsRuntime on Windows with an agent started as a .cmd or .bat program', () => {
  it.each(['C:\\npm\\agent.cmd', 'C:\\npm\\agent.bat'])(
    'puts a plain prompt on the cmd.exe line for %s, with no shell setup',
    async (command) => {
      const { spec, runtime } = await launchedLine(
        'Fix the login form.',
        undefined,
        CMD_ENV,
        command
      );
      expect(spec.invocation).toMatchObject({ kind: 'windows-command-line' });
      const line =
        spec.invocation.kind === 'windows-command-line' ? spec.invocation.rawArguments : '';
      expect(line).toContain('"Fix the login form."');
      await runtime.dispose();
    }
  );

  it.each([
    ['a prompt containing percent signs', 'use 100% of 50%'],
    ['a prompt containing double quotes and an ampersand', 'say "a" & "b"'],
    ['a prompt containing a line break', 'first\nsecond'],
    ['a prompt containing letters beyond ASCII', 'café'],
  ])('passes %s through a file, exactly, with no shell setup', async (_name, prompt) => {
    const { spec, runtime } = await launchedLine(prompt, undefined, CMD_ENV, 'C:\\npm\\agent.cmd');
    const line =
      spec.invocation.kind === 'windows-command-line' ? spec.invocation.rawArguments : '';
    expect(line).not.toContain(prompt);
    const file = /Read the file at (\S+) and/.exec(line)?.[1];
    expect(await readFile(file!, 'utf8')).toBe(prompt);
    await runtime.dispose();
  });
});

describe('TuiAgentsRuntime on Windows (property)', () => {
  it(
    'puts the prompt on a line cmd.exe reads only when it is plain, and otherwise only a pointer',
    async () => {
      const planArb = fc.record({
        shellSetup: fc.constantFrom(undefined, 'set READY=1'),
        comSpec: fc.constantFrom(
          'C:\\Windows\\System32\\cmd.exe',
          'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
        ),
        command: fc.constantFrom(
          'C:\\Tools\\agent.exe',
          'C:\\npm\\agent.cmd',
          'C:\\npm\\agent.bat'
        ),
      });
      const promptArb = fc.oneof(
        fc.stringMatching(/^[A-Za-z0-9 .,:;?'`$*+=@#~_/[\]{}-]{1,40}$/),
        fc
          .string({ unit: 'binary', minLength: 1, maxLength: 40 })
          .filter((text) => !text.includes('\0'))
      );
      await fc.assert(
        fc.asyncProperty(planArb, promptArb, async (plan, prompt) => {
          const { runtime, spawner, agentHost } = createRuntime(
            'win32',
            { Path: 'C:\\Tools', ComSpec: plan.comSpec },
            plan.command
          );
          try {
            const result = await runtime.startSession(input(prompt, plan.shellSetup));
            expect(result.success).toBe(true);
            const { invocation } = spawner.specs.at(-1)!;
            // The prompt the agent's command was built with at launch.
            const launched = vi
              .mocked(agentHost.buildPromptCommand)
              .mock.calls.at(-1)![1].initialPrompt;
            if (!passesThroughCmd(invocation)) {
              expect(launched).toBe(prompt);
              return;
            }
            const line = invocation.kind === 'windows-command-line' ? invocation.rawArguments : '';
            if (isCmdPlain(prompt)) {
              expect(launched).toBe(prompt);
              expect(line).toContain(prompt);
              return;
            }
            expect(isCmdPlain(launched!)).toBe(true);
            const file = /Read the file at (\S+) and/.exec(line)?.[1];
            expect(file).toBeDefined();
            expect(await readFile(file!, 'utf8')).toBe(prompt);
          } finally {
            await runtime.dispose();
          }
        }),
        { interruptAfterTimeLimit: TIMEOUT * 0.8, markInterruptAsFailure: true }
      );
    },
    TIMEOUT
  );
});
