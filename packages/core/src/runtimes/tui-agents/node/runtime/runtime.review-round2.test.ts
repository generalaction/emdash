import { err, ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { createManualClock, deferred, type ManualClock } from '@emdash/shared/testing';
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

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settleAll(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) await drain();
}

describe('PR #3496 round-2 review checks', () => {
  it('TuiAgentsRuntime: idle sweep while a fresh user start is awaiting preparePromptInput cancels the new start', async () => {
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
        root: '',
        supportsLocalSpawn: true,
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

    // User starts session 2; it claims generation and suspends in preparePromptInput BEFORE recordInput.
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
        root: '',
        supportsLocalSpawn: true,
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

describe('PR #3496 round-2 randomized variation (shared nonces, exitOnKill, gated env/trust, command err)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const SEEDS = 2000;
  const STEPS = 28;
  const KEYS = ['k1', 'k2', 'k3'] as const;
  type Key = (typeof KEYS)[number];
  type OpKind = 'start' | 'resume' | 'delete' | 'kill' | 'deactivate' | 'stop';

  it(`preserves invariants across ${SEEDS} seeds with shared nonces, exitOnKill, gated env/trust, and command err`, async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = mulberry32(seed + 100_000);
      const gates: Array<{ label: string; canReject: boolean; settle(fail: boolean): void }> = [];
      const gate = <T>(label: string, canReject: boolean, value: () => T): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          gates.push({
            label,
            canReject,
            settle: (fail) => (fail ? reject(new Error(`${label} failed`)) : resolve(value())),
          });
        });

      const ops: Array<{
        id: number;
        key: Key;
        kind: OpKind;
        nonce?: string;
        done: boolean;
        result?: { success: boolean; data?: { outcome?: string } };
      }> = [];
      const spawned: Array<{
        proc: FakePtyProcess;
        key: Key;
        opId: number;
        generation: number | undefined;
        exitEmitted: boolean;
      }> = [];
      const spills: Array<{ id: string; opId: number; cleanups: number }> = [];
      const releases = new Map<string, number>();
      const handedIn = new Set<string>();
      const lastNonceByKey = new Map<Key, string>();
      const reports = createRecordingConversationLifecycleReporter();
      const clock: ManualClock = createManualClock();
      let nextPid = 1;
      let nextOp = 0;

      const provider: ResolvedTuiProvider = {
        name: 'Test Agent',
        prompt: { kind: 'argv' },
        hooks: { kind: 'none' },
        buildCommand: () => ({ command: 'agent', args: ['run'], env: {} }),
      };
      const agentHost = {
        homeDir: '/home/test-user',
        resolveTuiProvider: () => provider,
        get: () => ({
          capabilities: { hooks: { kind: 'none' } },
          behavior: {
            trust: {
              trustWorkspace: () => gate('trust', true, () => undefined),
            },
          },
        }),
        buildPromptCommand: () =>
          gate('command', true, () =>
            random() < 0.15
              ? err({ type: 'command-failed' as const, message: 'bad command' })
              : ok({ command: 'agent', args: ['run'], env: {} })
          ),
      } as unknown as AgentPluginHost;
      const exec = {
        root: '',
        supportsLocalSpawn: true,
        exec: () => gate('exec', false, () => ({ stdout: '', stderr: '' })),
        execStreaming: () => Promise.resolve({ exitCode: 0 }),
        dispose: () => undefined,
      } as unknown as IExecutionContext;
      const spawner: PtySpawner = {
        spawn: (spec) => {
          const key = spec.cwd.slice('/workspace/'.length) as Key;
          const opId = Number(spec.env?.TEST_OP ?? -1);
          return gate('spawn', true, () => {
            const proc = new FakePtyProcess(nextPid++, { exitOnKill: random() < 0.5 });
            spawned.push({
              proc,
              key,
              opId,
              generation: (
                runtime as unknown as { generations: Map<string, number> }
              ).generations.get(key),
              exitEmitted: false,
            });
            return proc;
          });
        },
      };

      const runtime = new TuiAgentsRuntime({
        agentHost,
        env: () => gate('env', true, () => ({ PATH: '/bin', SHELL: '/bin/bash' })),
        exec,
        intents: createMemorySessionIntentStore(),
        conversationReports: reports,
        spawner,
        clock,
        platform: 'linux',
        spillPrompt: async (prompt) => {
          const opId = Number(/op-(\d+)/.exec(prompt)?.[1] ?? -1);
          return gate('spill', false, () => {
            if (random() < 0.2) {
              return { spilled: false, prompt, cleanup: async () => {} };
            }
            const spill = { id: `spill-${spills.length + 1}`, opId, cleanups: 0 };
            spills.push(spill);
            return {
              spilled: true,
              prompt: `read ${spill.id}`,
              cleanup: () => {
                spill.cleanups += 1;
                return gate('spill-cleanup', false, () => undefined);
              },
            };
          });
        },
        releaseGitCredentialChannel: (nonce) => {
          releases.set(nonce, (releases.get(nonce) ?? 0) + 1);
          return gate('release', false, () => undefined);
        },
        logger: noopLogger,
      });

      const _internals = runtime as unknown as {
        sessions: Map<string, { pty: { getPid(): number | undefined } | null } | undefined>;
        registry: { get(key: string): { getPid(): number | undefined } | undefined };
        gitCredentialChannels: { held: Map<string, string> };
        promptSpills: Map<string, unknown>;
        configs: Map<string, unknown>;
        generations: Map<string, number>;
      };

      const list = () =>
        peek(runtime.sessionsLiveModel.get(undefined)!.states.list) as Record<
          string,
          { status: string; pid?: number } | undefined
        >;

      const issue = (kind: OpKind, key: Key) => {
        const id = ++nextOp;
        const op: (typeof ops)[number] = { id, key, kind, done: false };
        ops.push(op);
        let run: Promise<unknown>;
        if (kind === 'start' || kind === 'resume') {
          // Reuse the previous nonce for this key 40% of the time (as the desktop does for live sessions).
          const reuse = lastNonceByKey.get(key);
          const nonce = reuse && random() < 0.4 ? reuse : `nonce-${id}`;
          lastNonceByKey.set(key, nonce);
          op.nonce = nonce;
          handedIn.add(nonce);
          const input: TuiAgentStartInput = {
            conversationId: key,
            providerId: 'test',
            cwd: `/workspace/${key}`,
            sessionId: kind === 'resume' && random() < 0.5 ? `provider-${id}` : null,
            model: null,
            initialPrompt: random() < 0.8 ? `prompt op-${id}` : undefined,
            trustWorkspace: random() < 0.3,
            cols: 120,
            rows: 30,
            providerVars: { TEST_OP: String(id) },
            gitCredentials: {
              mode: 'effective-account',
              channel: { port: 4000, nonce },
              hosts: ['github.com'],
            },
            ...(key === 'k2' ? { tmux: { identity: `id-${key}` } } : {}),
          };
          run = kind === 'start' ? runtime.startSession(input) : runtime.resumeSession(input);
        } else if (kind === 'delete') {
          run = runtime.deleteSession(key);
        } else if (kind === 'kill') {
          run = runtime.killSession(key);
        } else if (kind === 'deactivate') {
          run = runtime.deactivateSession(key, 'workspace-deactivated');
        } else {
          run = runtime.stopSession(key);
        }
        void run.then((result) => {
          op.done = true;
          op.result = result as (typeof op)['result'];
        });
      };

      const quiesce = async () => {
        for (let round = 0; round < 600; round += 1) {
          await settleAll();
          if (gates.length > 0) {
            gates.shift()!.settle(false);
            continue;
          }
          if (vi.getTimerCount() > 0) {
            vi.advanceTimersByTime(500);
            continue;
          }
          if (ops.every((o) => o.done)) return;
        }
        throw new Error('did not quiesce');
      };

      try {
        for (let step = 0; step < STEPS; step += 1) {
          const r = random();
          if (r < 0.34) {
            const kinds: OpKind[] = [
              'start',
              'start',
              'resume',
              'delete',
              'kill',
              'deactivate',
              'stop',
            ];
            issue(
              kinds[Math.floor(random() * kinds.length)]!,
              KEYS[Math.floor(random() * KEYS.length)]!
            );
            await settleAll();
          } else if (r < 0.78) {
            if (gates.length > 0) {
              const [g] = gates.splice(Math.floor(random() * gates.length), 1);
              g!.settle(g!.canReject && random() < 0.2);
              await settleAll();
            }
          } else if (r < 0.9) {
            if (spawned.length > 0) {
              const s = spawned[Math.floor(random() * spawned.length)]!;
              s.proc.emitData('chunk');
              await settleAll();
            }
          } else if (r < 0.96) {
            if (spawned.length > 0) {
              const s = spawned[Math.floor(random() * spawned.length)]!;
              if (!s.proc.isExited) {
                s.exitEmitted = true;
                s.proc.emitExit(
                  random() < 0.5 ? { exitCode: 0, signal: null } : { exitCode: 1, signal: null }
                );
                await settleAll();
              }
            }
          } else {
            await clock.advanceBy(1);
            vi.advanceTimersByTime(500);
            await settleAll();
          }

          for (const spill of spills) expect(spill.cleanups, spill.id).toBeLessThanOrEqual(1);
          for (const s of spawned) expect(s.proc.killCount).toBeLessThanOrEqual(1);
        }

        await quiesce();
        for (const key of KEYS) issue('delete', key);
        await quiesce();
        for (const key of KEYS) expect(list()[key]).toBeUndefined();
        await runtime.dispose();
        await quiesce();

        for (const s of spawned) {
          expect(s.proc.killCount, `pid ${s.proc.getPid()} op ${s.opId}`).toBe(1);
        }
        for (const spill of spills) expect(spill.cleanups, spill.id).toBe(1);
        for (const nonce of handedIn) {
          // A shared nonce can be released and re-handed-in across separate non-overlapping lifecycles,
          // so it must be released at least once (never leaked).
          expect(releases.get(nonce) ?? 0, `nonce ${nonce} leaked`).toBeGreaterThanOrEqual(1);
        }
      } catch (error) {
        const trail = ops.map((o) => `${o.kind}(${o.key})#${o.id}`).join(' ');
        throw new Error(`seed ${seed}: ${String(error)}\nops: ${trail}`, { cause: error });
      }
    }
  }, 600_000);
});
