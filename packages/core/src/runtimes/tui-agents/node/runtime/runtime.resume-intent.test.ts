/**
 * Examples (not a property): an agent launches in resume mode exactly when a resume carries a
 * provider session id; the domain is six cases, so they are listed.
 *   3f197b1a96  (#490) every launch used the CLI's resume flags, so new workspaces showed "No
 *               conversation found"
 */
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { describe, expect, it } from 'vitest';
import type { AgentPluginHost, ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import type { IExecutionContext } from '#services/exec/api';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { TuiAgentsRuntime } from './runtime';

describe('TuiAgentsRuntime resume intent', () => {
  it.each([
    ['start', null, false],
    ['start', '', false],
    ['start', 'provider-1', false],
    ['resume', null, false],
    ['resume', '', false],
    ['resume', 'provider-1', true],
  ] as const)('%s with session id %j resumes: %s', async (kind, sessionId, resuming) => {
    const calls: Array<{ isResuming: boolean; initialPrompt?: string }> = [];
    const provider: ResolvedTuiProvider = {
      name: 'Test Agent',
      prompt: { kind: 'argv' },
      hooks: { kind: 'none' },
      buildCommand: () => ({ command: 'agent', args: [], env: {} }),
    };
    const agentHost = {
      homeDir: '/home/test',
      resolveTuiProvider: () => provider,
      get: () => ({ capabilities: { hooks: { kind: 'none' } }, behavior: {} }),
      buildPromptCommand: async (
        _id: string,
        ctx: { isResuming: boolean; initialPrompt?: string }
      ) => {
        calls.push({ isResuming: ctx.isResuming, initialPrompt: ctx.initialPrompt });
        return ok({ command: 'agent', args: [], env: {} });
      },
    } as unknown as AgentPluginHost;
    const runtime = new TuiAgentsRuntime({
      agentHost,
      env: async () => ({ PATH: '/bin', SHELL: '/bin/sh' }),
      exec: {
        root: '',
        supportsLocalSpawn: true,
        exec: async () => ({ stdout: '', stderr: '' }),
        execStreaming: async () => ({ exitCode: 0 }),
        dispose: () => undefined,
      } as unknown as IExecutionContext,
      intents: createMemorySessionIntentStore(),
      spawner: new FakePtySpawner(),
      platform: 'linux',
      logger: noopLogger,
      spillPrompt: async (prompt) => ({ spilled: false, prompt, cleanup: async () => {} }),
    });
    try {
      const input = {
        conversationId: 'c1',
        providerId: 'test',
        cwd: '/workspace/c1',
        sessionId,
        model: null,
        initialPrompt: 'build it',
        cols: 80,
        rows: 24,
      };
      const result =
        kind === 'start' ? await runtime.startSession(input) : await runtime.resumeSession(input);
      expect(result.success).toBe(true);
      expect(calls).toEqual([
        { isResuming: resuming, initialPrompt: resuming ? undefined : 'build it' },
      ]);
    } finally {
      await runtime.dispose();
    }
  });
});
