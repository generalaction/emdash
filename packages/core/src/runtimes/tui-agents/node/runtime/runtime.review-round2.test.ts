import { err, ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { createManualClock, deferred, mulberry32, type ManualClock } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TuiAgentStartInput } from '#runtimes/tui-agents/api';
import type { AgentPluginHost, ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import { createRecordingConversationLifecycleReporter } from '#services/conversation-reports/node/testing';
import type { IExecutionContext } from '#services/exec/api';
import { makeTmuxSessionName, type PtySpawner } from '#services/pty/api';
import { FakePtyProcess, FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { TuiAgentsRuntime } from './runtime';

function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settleAll(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) await drain();
}

describe('PR #3496 round-2 review checks', () => {
  it('TuiAgentsRuntime: an idle sweep while a fresh start is writing its prompt file does not cancel the start', async () => {
    const clock = createManualClock(0);
    const spawner = new FakePtySpawner({ exitOnKill: false });
    const spillGate = deferred<void>();
    const enteredSpill = deferred<void>();
    const provider: ResolvedTuiProvider = {
      name: 'Test Agent',
      prompt: { kind: 'argv' },
      hooks: { kind: 'none' },
      buildCommand: () => ({ command: 'agent', args: ['run'], env: {} }),
    };
    const agentHost = {
      homeDir: '/home/test-user',
      resolveTuiProvider: () => provider,
      get: () => ({ capabilities: { hooks: { kind: 'none' } }, behavior: {} }),
      buildPromptCommand: async () => ok({ command: 'agent', args: ['run'], env: {} }),
    } as unknown as AgentPluginHost;
    const runtime = new TuiAgentsRuntime({
      agentHost,
      env: async () => ({ PATH: '/bin', SHELL: '/bin/bash' }),
      exec: {
        exec: async () => ({ stdout: '', stderr: '' }),
        execStreaming: async () => ({ exitCode: 0 }),
        dispose: () => undefined,
      },
      intents: createMemorySessionIntentStore(),
      spawner,
      clock,
      lifecycle: { session: { kind: 'idle-after', outputMs: 1_000 } },
      spillPrompt: async (prompt) => {
        if (prompt === 'second') {
          enteredSpill.resolve();
          await spillGate.promise;
        }
        return { spilled: false, prompt, cleanup: async () => {} };
      },
      logger: noopLogger,
    });

    const base: TuiAgentStartInput = {
      conversationId: 'c1',
      providerId: 'claude',
      cwd: '/repo',
      cols: 80,
      rows: 24,
      sessionId: null,
      model: null,
    };

    // Start 1 runs and exits, then becomes idle.
    await expect(runtime.startSession({ ...base, initialPrompt: 'first' })).resolves.toEqual(
      ok({ outcome: 'started' })
    );
    spawner.processes[0]!.emitExit({ exitCode: 0, signal: null });
    await clock.advanceBy(5_000);

    // User starts session 2; it records its input, claims its generation and suspends in the prompt spill.
    const second = runtime.startSession({ ...base, initialPrompt: 'second' });
    await enteredSpill.promise;

    // Idle sweep fires now.
    await runtime.deactivateSession('c1', 'idle');

    spillGate.resolve();
    const result = await second;
    await runtime.dispose();

    // Expected: an idle sweep must not cancel a start the user just asked for.
    expect(result).toEqual(ok({ outcome: 'started' }));
  });

  it('TuiAgentsRuntime: a quick restart waits for the tmux kill of the stop before it', async () => {
    const listGate = deferred<void>();
    const enteredStopList = deferred<void>();
    const killedNames: string[] = [];
    const identity = 'proj:task:c1';
    const tmuxName = makeTmuxSessionName(identity, 'repo');
    let listCalls = 0;

    const spawner = new FakePtySpawner({ exitOnKill: false });
    const provider: ResolvedTuiProvider = {
      name: 'Test Agent',
      prompt: { kind: 'argv' },
      hooks: { kind: 'none' },
      buildCommand: () => ({ command: 'agent', args: ['run'], env: {} }),
    };
    const agentHost = {
      homeDir: '/home/test-user',
      resolveTuiProvider: () => provider,
      get: () => ({ capabilities: { hooks: { kind: 'none' } }, behavior: {} }),
      buildPromptCommand: async () => ok({ command: 'agent', args: ['run'], env: {} }),
    } as unknown as AgentPluginHost;

    const runtime = new TuiAgentsRuntime({
      agentHost,
      env: async () => ({ PATH: '/bin', SHELL: '/bin/bash' }),
      exec: {
        exec: async (_cmd, args) => {
          if (args?.[0] === 'list-sessions') {
            listCalls += 1;
            if (listCalls === 2) {
              // stopSession's fire-and-forget killTmuxForConfig
              enteredStopList.resolve();
              await listGate.promise;
            }
            return { stdout: `${tmuxName}\t100\t\n`, stderr: '' };
          }
          if (args?.[0] === 'kill-session') {
            killedNames.push(args[2] ?? '');
          }
          return { stdout: '', stderr: '' };
        },
        execStreaming: async () => ({ exitCode: 0 }),
        dispose: () => undefined,
      },
      intents: createMemorySessionIntentStore(),
      spawner,
      platform: 'linux',
      logger: noopLogger,
    });

    const input: TuiAgentStartInput = {
      conversationId: 'c1',
      providerId: 'claude',
      cwd: '/repo',
      cols: 80,
      rows: 24,
      sessionId: null,
      model: null,
      tmux: { identity },
    };

    await expect(runtime.startSession(input)).resolves.toEqual(ok({ outcome: 'started' }));
    await runtime.stopSession('c1');
    await enteredStopList.promise;

    // A quick restart while the stop's tmux kill is still in flight waits for it.
    let restarted = false;
    const restart = runtime.startSession(input).then((result) => {
      restarted = true;
      return result;
    });
    await settleAll();
    expect(restarted).toBe(false);
    expect(spawner.processes).toHaveLength(1);

    // The stop kills the stopped session's tmux session; only then does the restart spawn.
    listGate.resolve();
    await expect(restart).resolves.toEqual(ok({ outcome: 'started' }));
    expect(killedNames).toHaveLength(1);
    expect(spawner.processes).toHaveLength(2);
    expect(spawner.processes[1]!.killCount).toBe(0);
    await settleAll();
    expect(killedNames).toHaveLength(1);
    await runtime.dispose();
  });
});
