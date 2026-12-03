/**
 * Guards the generation check on a TUI PTY's exit (runtime.ts `onExit`). The registry already
 * drops exits of PTYs it no longer holds; the one window where a PTY is still registered but
 * no longer current is an eviction's tmux step: the `generation` step has run, the
 * `pty-registry` step has not. An exit arriving then must not act for the evicted session
 * (end it a second time, persist a suspended intent, release its spill or channel).
 */
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import type { AgentPluginHost, ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import { createRecordingConversationLifecycleReporter } from '#services/conversation-reports/node/testing';
import type { IExecutionContext } from '#services/exec/api';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { TuiAgentsRuntime } from './runtime';

describe('TuiAgentsRuntime exit during an eviction', () => {
  it('ignores the exit of a PTY whose session is being evicted', async () => {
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
      buildPromptCommand: async () => ok({ command: 'agent', args: [], env: {} }),
    } as unknown as AgentPluginHost;
    // tmux lookups resolve at once until `hold` is set; then they wait for the test.
    let hold: ReturnType<typeof deferred<void>> | null = null;
    const exec = {
      root: '',
      supportsLocalSpawn: true,
      exec: async () => {
        if (hold) await hold.promise;
        return { stdout: '', stderr: '' };
      },
      execStreaming: async () => ({ exitCode: 0 }),
      dispose: () => undefined,
    } as unknown as IExecutionContext;
    const spawner = new FakePtySpawner({ exitOnKill: false });
    const reports = createRecordingConversationLifecycleReporter();
    const released: string[] = [];
    const runtime = new TuiAgentsRuntime({
      agentHost,
      env: async () => ({ PATH: '/bin', SHELL: '/bin/sh' }),
      exec,
      intents: createMemorySessionIntentStore(),
      conversationReports: reports,
      spawner,
      platform: 'linux',
      logger: noopLogger,
      releaseGitCredentialChannel: async (nonce) => {
        released.push(nonce);
      },
    });
    try {
      const started = await runtime.startSession({
        conversationId: 'c1',
        providerId: 'test',
        cwd: '/workspace/c1',
        sessionId: null,
        model: null,
        initialPrompt: undefined,
        cols: 80,
        rows: 24,
        tmux: { identity: 'c1-identity' },
        gitCredentials: {
          mode: 'effective-account',
          channel: { port: 1, nonce: 'n1' },
          hosts: ['github.com'],
        },
      });
      expect(started.success).toBe(true);
      const endedBefore = reports.ended.filter((k) => k === 'c1').length;

      hold = deferred<void>();
      const deleting = runtime.deleteSession('c1');
      await Promise.resolve();
      // The eviction is inside its tmux step; the PTY is still registered. It exits now.
      spawner.processes[0]!.emitExit({ exitCode: 1, signal: null });
      hold.resolve();
      await deleting;

      // The eviction ends the session once; the stale exit adds nothing.
      expect(reports.ended.filter((k) => k === 'c1').length - endedBefore).toBe(1);
      expect(released).toEqual(['n1']);
    } finally {
      await runtime.dispose();
    }
  });
});
