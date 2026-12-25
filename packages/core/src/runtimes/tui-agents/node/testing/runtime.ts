import { readFile } from 'node:fs/promises';
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { expect, vi } from 'vitest';
import type { AgentPluginHost } from '#services/agent-plugins/api/plugins';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/node';
import type { PromptSpillResult } from '../runtime/prompt-spill';
import { TuiAgentsRuntime } from '../runtime/runtime';

type Build = (context: { initialPrompt?: string }) => Promise<unknown>;
type FileExists = (path: string) => boolean;

export type RuntimeFactoryOptions = {
  platform?: NodeJS.Platform;
  env?: Record<string, string>;
  command?: string;
  fileExists?: FileExists;
  spillPrompt?: (prompt: string) => Promise<PromptSpillResult>;
  build?: Build;
};

export type RuntimeFactoryResult = {
  runtime: TuiAgentsRuntime;
  spawner: FakePtySpawner;
  exec: ReturnType<typeof vi.fn>;
  agentHost: AgentPluginHost;
  buildPromptCommand: ReturnType<typeof vi.fn>;
};

const WINDOWS_ENV = { Path: 'C:\\Tools', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
const POSIX_ENV = { PATH: '/usr/bin:/bin', SHELL: '/bin/bash', HOME: '/home/test' };

export function createRuntime(options?: RuntimeFactoryOptions): RuntimeFactoryResult;
export function createRuntime(
  platform: NodeJS.Platform,
  command: string,
  options?: Pick<RuntimeFactoryOptions, 'build' | 'spillPrompt'>
): RuntimeFactoryResult;
export function createRuntime(
  platform: NodeJS.Platform,
  env: Record<string, string>,
  command?: string,
  fileExists?: FileExists,
  spillPrompt?: (prompt: string) => Promise<PromptSpillResult>
): RuntimeFactoryResult;
export function createRuntime(
  first: NodeJS.Platform | RuntimeFactoryOptions = {},
  second?: string | Record<string, string>,
  third?: string | Pick<RuntimeFactoryOptions, 'build' | 'spillPrompt'>,
  fourth?: FileExists,
  fifth?: (prompt: string) => Promise<PromptSpillResult>
): RuntimeFactoryResult {
  let options: RuntimeFactoryOptions;
  if (typeof first === 'object') {
    options = first;
  } else if (typeof second === 'string') {
    options = {
      platform: first,
      command: second,
      ...(typeof third === 'object' ? third : {}),
    };
  } else {
    options = {
      platform: first,
      env: second,
      command: typeof third === 'string' ? third : undefined,
      fileExists: fourth,
      spillPrompt: fifth,
    };
  }

  const platform = options.platform ?? 'linux';
  const command =
    options.command ?? (platform === 'win32' ? 'C:\\Tools\\agent.exe' : '/usr/bin/agent');
  const env = options.env ?? (platform === 'win32' ? WINDOWS_ENV : POSIX_ENV);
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
  const agentHost = {
    homeDir: platform === 'win32' ? 'C:\\Users\\test' : '/home/test',
    resolveTuiProvider: vi.fn(() => ({
      name: 'Test Agent',
      prompt: { kind: 'argv' },
      hooks: { kind: 'none' },
      buildCommand: () => ({ command: 'agent', args: [], env: {} }),
    })),
    get: vi.fn(() => ({ capabilities: { hooks: { kind: 'none' } }, behavior: {} })),
    buildPromptCommand,
  } as unknown as AgentPluginHost;
  const exec = vi.fn(() => Promise.resolve({ stdout: '', stderr: '' }));
  const runtime = new TuiAgentsRuntime({
    agentHost,
    env: async () => env,
    exec: {
      exec,
      execStreaming: vi.fn(() => Promise.resolve({ exitCode: 0 })),
      dispose: vi.fn(),
    },
    intents: createMemorySessionIntentStore(),
    spawner,
    platform,
    fileExists: options.fileExists ?? (() => false),
    ...(options.spillPrompt ? { spillPrompt: options.spillPrompt } : {}),
    logger: noopLogger,
  });
  return { runtime, spawner, exec, agentHost, buildPromptCommand };
}

export async function pointedContents(
  buildPromptCommand: ReturnType<typeof vi.fn>
): Promise<string> {
  const context = buildPromptCommand.mock.calls.at(-1)?.[1] as
    | { initialPrompt?: string }
    | undefined;
  const file = context?.initialPrompt
    ? /Read the file at (.+?) and complete the task/.exec(context.initialPrompt)?.[1]
    : undefined;
  expect(file).toBeDefined();
  return readFile(file!, 'utf8');
}
