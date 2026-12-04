import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it, vi } from 'vitest';
import type { AgentPluginHost } from '#services/agent-plugins/api/plugins';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/node';
import type { TuiAgentStartInput } from '../../api';
import type { PromptSpillResult } from './prompt-spill';
import { TuiAgentsRuntime } from './runtime';

// On Windows, cmd.exe reads the agent's command line when a cmd shell setup runs first or when the
// agent is a .cmd or .bat program. The first prompt then reaches the agent exactly as written: on
// the line when it is plain, otherwise through a file that a plain pointer on the line names.

function createRuntime(
  platform: NodeJS.Platform,
  userEnv: NodeJS.ProcessEnv,
  command = 'C:\\Tools\\agent.exe',
  fileExists?: (path: string) => boolean,
  spillPrompt?: (prompt: string) => Promise<PromptSpillResult>,
  promptFolderRecord?: string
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
    // No file on the machine running the tests decides how the agent is found.
    fileExists: fileExists ?? (() => false),
    ...(spillPrompt ? { spillPrompt } : {}),
    ...(promptFolderRecord ? { promptFolderRecord } : {}),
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
    const file = /Read the file at (.+) and complete the task/.exec(line)?.[1];
    expect(file).toBeDefined();
    expect(await readFile(file!, 'utf8')).toBe(prompt);
    await runtime.dispose();
  });

  it('refuses to start, sending nothing, when no plain folder can hold the prompt file', async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-roots-'));
    // tmpdir() reads TMPDIR on POSIX systems and TEMP or TMP on Windows: set all three.
    const saved = Object.fromEntries(
      ['TMPDIR', 'TEMP', 'TMP', 'SystemRoot'].map((key) => [key, process.env[key]])
    );
    try {
      await mkdir(join(base, 'Jörg'));
      for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = join(base, 'Jörg');
      delete process.env.SystemRoot;
      const { runtime, spawner } = createRuntime('win32', CMD_ENV);
      const result = await runtime.startSession(input('say "hi"', 'set READY=1'));
      expect(result).toMatchObject({
        success: false,
        error: { type: 'spawn-failed', message: expect.stringContaining('could not be delivered') },
      });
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
    const file = /Read the file at (.+) and complete the task/.exec(line)?.[1];
    expect(await readFile(file!, 'utf8')).toBe(prompt);
    await runtime.dispose();
  });
});

describe('TuiAgentsRuntime on Windows: the prompt step uses the plan that is spawned', () => {
  it.each(['PATH', 'Path'])(
    'passes the prompt through a file when the provider %s finds a .CMD agent',
    async (key) => {
      const { runtime, spawner } = createRuntime(
        'win32',
        { Path: 'C:\\Windows\\System32', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        'myagent',
        (path) => path.toLowerCase() === 'c:\\providers\\myagent.cmd'
      );
      const prompt = 'say "hi" & use 100% of it';
      const result = await runtime.startSession({
        ...input(prompt),
        providerVars: { [key]: 'C:\\providers' },
      });
      expect(result.success).toBe(true);
      const { invocation } = spawner.specs.at(-1)!;
      expect(invocation.kind).toBe('windows-command-line');
      const line = invocation.kind === 'windows-command-line' ? invocation.rawArguments : '';
      expect(line).toContain('myagent.CMD');
      expect(line).not.toContain(prompt);
      const file = /Read the file at (.+) and complete the task/.exec(line)?.[1];
      expect(await readFile(file!, 'utf8')).toBe(prompt);
      await runtime.dispose();
    }
  );

  it('passes the prompt through a file when a resumed agent exits at once and starts fresh', async () => {
    const { runtime, spawner } = createRuntime('win32', CMD_ENV, 'C:\\npm\\agent.cmd');
    const prompt = 'say "hi" & use 100% of it';
    const result = await runtime.resumeSession({ ...input(prompt), sessionId: 'provider-session' });
    expect(result.success).toBe(true);
    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    await vi.waitFor(() => {
      expect(spawner.specs).toHaveLength(2);
    });
    for (const spec of spawner.specs) {
      const line =
        spec.invocation.kind === 'windows-command-line' ? spec.invocation.rawArguments : '';
      expect(line).not.toContain(prompt);
      expect(line).not.toContain('100%');
    }
    const fresh = spawner.specs[1]!.invocation;
    const line = fresh.kind === 'windows-command-line' ? fresh.rawArguments : '';
    const file = /Read the file at (.+) and complete the task/.exec(line)?.[1];
    expect(await readFile(file!, 'utf8')).toBe(prompt);
    await runtime.dispose();
  });

  it('passes the prompt through a file when a PowerShell shell setup starts a .cmd agent', async () => {
    const { runtime, spawner, agentHost } = createRuntime(
      'win32',
      { Path: 'C:\\Tools', ComSpec: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' },
      'C:\\npm\\agent.cmd'
    );
    const prompt = 'say "hi" & use 100% of it';
    expect((await runtime.startSession(input(prompt, '$env:READY = 1'))).success).toBe(true);
    expect(spawner.specs.at(-1)!.invocation.kind).toBe('argv');
    const delivered = vi.mocked(agentHost.buildPromptCommand).mock.calls.at(-1)![1].initialPrompt!;
    expect(delivered).not.toBe(prompt);
    const file = /Read the file at (.+) and complete the task/.exec(delivered)?.[1];
    expect(await readFile(file!, 'utf8')).toBe(prompt);
    await runtime.dispose();
  });

  it('refuses to spawn a cmd.exe line whose prompt step left a prompt that is not plain', async () => {
    const { runtime, spawner } = createRuntime(
      'win32',
      CMD_ENV,
      'C:\\npm\\agent.cmd',
      undefined,
      async () => ({
        prompt: 'still 100% "quoted"',
        spilled: true,
        cleanup: async () => undefined,
      })
    );
    const result = await runtime.startSession(input('say "hi"'));
    expect(result).toMatchObject({ success: false, error: { type: 'spawn-failed' } });
    expect(spawner.specs).toEqual([]);
    await runtime.dispose();
  });

  it('writes a new file for a different prompt instead of reusing the earlier one', async () => {
    const { runtime } = createRuntime('win32', CMD_ENV, 'C:\\npm\\agent.cmd');
    const internals = runtime as unknown as {
      claimGeneration(id: string): number;
      promptForLine(id: string, generation: number, prompt: string, cmd: boolean): Promise<string>;
    };
    const generation = internals.claimGeneration('conversation-9');
    const first = await internals.promptForLine('conversation-9', generation, 'one "a"', true);
    const again = await internals.promptForLine('conversation-9', generation, 'one "a"', true);
    const second = await internals.promptForLine('conversation-9', generation, 'two "b"', true);
    expect(again).toBe(first);
    expect(second).not.toBe(first);
    const file = /Read the file at (.+) and complete the task/.exec(second)?.[1];
    expect(await readFile(file!, 'utf8')).toBe('two "b"');
    await runtime.dispose();
  });

  it("records a prompt folder made in Windows' own Temp folder", async () => {
    const base = await mkdtemp(join(tmpdir(), 'cmd-spill-roots-'));
    const saved = Object.fromEntries(
      ['TMPDIR', 'TEMP', 'TMP', 'SystemRoot'].map((key) => [key, process.env[key]])
    );
    try {
      await mkdir(join(base, 'Jörg'));
      await mkdir(join(base, 'Windows', 'Temp'), { recursive: true });
      for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = join(base, 'Jörg');
      process.env.SystemRoot = join(base, 'Windows');
      const record = join(base, 'data', 'tui-prompt-folders.txt');
      const { runtime } = createRuntime(
        'win32',
        CMD_ENV,
        'C:\\npm\\agent.cmd',
        undefined,
        undefined,
        record
      );
      expect((await runtime.startSession(input('say "hi"'))).success).toBe(true);
      expect(await readFile(record, 'utf8')).toContain(join(base, 'Windows', 'Temp'));
      await runtime.dispose();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(base, { recursive: true, force: true });
    }
  });
});
