import { err, ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { createManualClock, mulberry32, type ManualClock } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TuiAgentStartInput } from '#runtimes/tui-agents/api';
import type { AgentPluginHost, ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import { createRecordingConversationLifecycleReporter } from '#services/conversation-reports/node/testing';
import type { IExecutionContext } from '#services/exec/api';
import type { PtySpawner, PtySpawnSpec } from '#services/pty/api';
import { FakePtyProcess } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { TuiAgentsRuntime } from './runtime';

/**
 * Randomized interleavings of session operations against every asynchronous step the
 * runtime takes (prompt spill and its removal, command building, tmux lookups, PTY spawns
 * resolving or rejecting in any order, credential channel releases, respawn timers), plus
 * process output and exits, for several keys. Every await is gated and released explicitly by
 * the seeded schedule; nothing depends on real time.
 */

const SEEDS = Number(process.env.TUI_INTERLEAVING_SEEDS ?? 3000);
const STEPS = 32;
const KEYS = ['k1', 'k2'] as const;
const VARIED_KEYS = ['k1', 'k2', 'k3'] as const;
type Key = (typeof VARIED_KEYS)[number];
type OpKind = 'start' | 'resume' | 'delete' | 'kill' | 'deactivate' | 'idle' | 'stop' | 'resize';
/** Idle threshold given to the runtime; idle sweeps run at random points. */
const IDLE_MS = 1_000;

interface Gate {
  label: string;
  canReject: boolean;
  settle(reject: boolean): void;
}

interface Op {
  id: number;
  key: Key;
  kind: OpKind;
  nonce?: string;
  /** Manual-clock time the operation was requested at. */
  at: number;
  done: boolean;
  idleChecked?: boolean;
  result?: { success: boolean; data?: { outcome?: string }; error?: unknown };
}

interface Spawned {
  proc: FakePtyProcess;
  key: Key;
  opId: number;
  /** The runtime generation that was current for the key when this process was spawned. */
  generation: number | undefined;
  exitEmitted: boolean;
  size: { cols: number; rows: number };
}

interface Spill {
  id: string;
  opId: number;
  cleanups: number;
}

function drain(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settleAll(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) await drain();
}

class Harness {
  readonly gates: Gate[] = [];
  readonly ops: Op[] = [];
  readonly spawned: Spawned[] = [];
  readonly spills: Spill[] = [];
  readonly releases = new Map<string, number>();
  readonly handedIn = new Set<string>();
  readonly reports = createRecordingConversationLifecycleReporter();
  readonly clock: ManualClock = createManualClock();
  readonly runtime: TuiAgentsRuntime;
  /** The last size the runtime accepted for each key since its last delete. */
  readonly viewSizes = new Map<Key, { cols: number; rows: number }>();
  private nextPid = 1000;
  private nextOp = 0;
  private dataSeq = 0;

  constructor(readonly random: () => number) {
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
      buildPromptCommand: () =>
        this.gate('command', true, () => ok({ command: 'agent', args: ['run'], env: {} })),
    } as unknown as AgentPluginHost;
    const exec = {
      exec: () => this.gate('exec', false, () => ({ stdout: '', stderr: '' })),
      execStreaming: () => Promise.resolve({ exitCode: 0 }),
      dispose: () => undefined,
    } as unknown as IExecutionContext;
    const spawner: PtySpawner = {
      spawn: (spec: PtySpawnSpec) => {
        const key = spec.cwd.slice('/workspace/'.length) as Key;
        const opId = Number(spec.env?.TEST_OP ?? -1);
        return this.gate('spawn', true, () => {
          const proc = new FakePtyProcess(this.nextPid++, { exitOnKill: false });
          this.spawned.push({
            proc,
            key,
            opId,
            generation: this.generationOf(key),
            exitEmitted: false,
            size: { cols: spec.cols, rows: spec.rows },
          });
          return proc;
        });
      },
    };
    this.runtime = new TuiAgentsRuntime({
      agentHost,
      env: async () => ({ PATH: '/bin', SHELL: '/bin/bash' }),
      exec,
      intents: createMemorySessionIntentStore(),
      conversationReports: this.reports,
      spawner,
      clock: this.clock,
      platform: 'linux',
      lifecycle: { session: { kind: 'idle-after', outputMs: IDLE_MS } },
      spillPrompt: async (prompt) => {
        const opId = Number(/op-(\d+)/.exec(prompt)?.[1] ?? -1);
        return this.gate('spill', false, () => {
          const spill: Spill = { id: `spill-${this.spills.length + 1}`, opId, cleanups: 0 };
          this.spills.push(spill);
          return {
            spilled: true,
            prompt: `read ${spill.id}`,
            cleanup: () => {
              spill.cleanups += 1;
              return this.gate('spill-cleanup', false, () => undefined);
            },
          };
        });
      },
      releaseGitCredentialChannel: (nonce) => {
        this.releases.set(nonce, (this.releases.get(nonce) ?? 0) + 1);
        return this.gate('release', false, () => undefined);
      },
      logger: noopLogger,
    });
  }

  private gate<T>(label: string, canReject: boolean, value: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.gates.push({
        label,
        canReject,
        settle: (fail) => (fail ? reject(new Error(`${label} failed`)) : resolve(value())),
      });
    });
  }

  generationOf(key: Key): number | undefined {
    return (this.runtime as unknown as { generations: Map<string, number> }).generations.get(key);
  }

  internals() {
    return this.runtime as unknown as {
      sessions: Map<string, { pty: { getPid(): number | undefined } | null } | undefined>;
      registry: { get(key: string): { getPid(): number | undefined } | undefined };
      gitCredentialChannels: { held: Map<string, string> };
      promptSpills: Map<string, unknown>;
      configs: Map<string, unknown>;
      logs: Map<string, { source: { snapshot(): { data: { text: string } } } }>;
      lifecycle: { activity(key: string): { lastOutputAt: number | null } };
    };
  }

  list(): Record<string, { status: string; pid?: number } | undefined> {
    return peek(this.runtime.sessionsLiveModel.get(undefined)!.states.list) as Record<
      string,
      { status: string; pid?: number }
    >;
  }

  issue(kind: OpKind, key: Key): void {
    if (kind === 'resize') {
      // A view's size (synchronous, so not an operation), or one a terminal cannot have.
      const size =
        this.random() < 0.15
          ? { cols: 0, rows: 30 }
          : {
              cols: 20 + Math.floor(this.random() * 180),
              rows: 5 + Math.floor(this.random() * 75),
            };
      const result = this.runtime.resize(key, size.cols, size.rows);
      if (result.success && size.cols > 0) this.viewSizes.set(key, size);
      return;
    }
    if (kind === 'delete') this.viewSizes.delete(key);
    const id = ++this.nextOp;
    const op: Op = { id, key, kind, at: this.clock.now(), done: false };
    this.ops.push(op);
    let run: Promise<unknown>;
    if (kind === 'start' || kind === 'resume') {
      op.nonce = `nonce-${id}`;
      this.handedIn.add(op.nonce);
      const input: TuiAgentStartInput = {
        conversationId: key,
        providerId: 'test',
        cwd: `/workspace/${key}`,
        sessionId: kind === 'resume' && this.random() < 0.6 ? `provider-${id}` : null,
        model: null,
        initialPrompt: `prompt op-${id}`,
        cols: 120,
        rows: 30,
        providerVars: { TEST_OP: String(id) },
        gitCredentials: {
          mode: 'effective-account',
          channel: { port: 4000, nonce: op.nonce },
          hosts: ['github.com'],
        },
        ...(key === 'k2' ? { tmux: { identity: `identity-${key}` } } : {}),
      };
      run = kind === 'start' ? this.runtime.startSession(input) : this.runtime.resumeSession(input);
    } else if (kind === 'delete') {
      run = this.runtime.deleteSession(key);
    } else if (kind === 'kill') {
      run = this.runtime.killSession(key);
    } else if (kind === 'deactivate') {
      run = this.runtime.deactivateSession(key, 'workspace-deactivated');
    } else if (kind === 'idle') {
      run = this.runtime.deactivateSession(key, 'idle');
    } else {
      run = this.runtime.stopSession(key);
    }
    void run.then((result) => {
      op.done = true;
      op.result = result as Op['result'];
    });
  }

  lastOp(key: Key): Op | undefined {
    for (let i = this.ops.length - 1; i >= 0; i -= 1) {
      if (this.ops[i]!.key === key) return this.ops[i];
    }
    return undefined;
  }

  /** The current session's live process for the key, if the runtime has one. */
  currentProcess(key: Key): Spawned | undefined {
    const pid = this.internals().sessions.get(key)?.pty?.getPid();
    return pid === undefined ? undefined : this.spawned.find((s) => s.proc.getPid() === pid);
  }

  /** A newer generation owns the key (while a key is being evicted, none does). */
  isStale(s: Spawned): boolean {
    const current = this.generationOf(s.key);
    return current !== undefined && current !== s.generation;
  }

  fingerprint(key: Key) {
    const internals = this.internals();
    return JSON.stringify({
      list: this.list()[key] ?? null,
      registry: internals.registry.get(key)?.getPid() ?? null,
      sessionPty: internals.sessions.get(key)?.pty?.getPid() ?? null,
      held: internals.gitCredentialChannels.held.get(key) ?? null,
      spill: internals.promptSpills.has(key),
      config: internals.configs.has(key),
      output: internals.logs.get(key)?.source.snapshot().data.text ?? null,
      lastOutputAt: internals.lifecycle.activity(key).lastOutputAt,
      spillCleanups: this.spills.map((s) => s.cleanups),
      releases: [...this.releases.entries()],
      ended: this.reports.ended.filter((k) => k === key).length,
      activities: this.reports.activities.filter((k) => k === key).length,
    });
  }

  async emitFromStale(s: Spawned, what: 'data' | 'exit'): Promise<void> {
    // A stop or eviction keeps a starting tmux client registered until it attaches or exits,
    // and goes on when it does: that is not an older process reaching a newer session.
    const ending = this.internals().registry.get(s.key)?.getPid() === s.proc.getPid();
    const stale = this.isStale(s) && !ending;
    const before = stale ? this.fingerprint(s.key) : null;
    await this.clock.advanceBy(1);
    if (what === 'data') {
      s.proc.emitData(`<pid:${s.proc.getPid()}:${++this.dataSeq}>`);
    } else {
      s.exitEmitted = true;
      s.proc.emitExit(
        this.random() < 0.5 ? { exitCode: 0, signal: null } : { exitCode: 1, signal: null }
      );
    }
    await settleAll();
    if (before !== null) {
      // (a) Nothing from an older generation may change a newer one's state.
      expect(
        JSON.parse(this.fingerprint(s.key)),
        `stale ${what} from pid ${s.proc.getPid()}`
      ).toEqual(JSON.parse(before));
    }
  }

  checkStep(): void {
    const internals = this.internals();
    for (const spill of this.spills) expect(spill.cleanups, spill.id).toBeLessThanOrEqual(1);
    for (const [nonce, count] of this.releases) expect(count, nonce).toBeLessThanOrEqual(1);
    for (const s of this.spawned) expect(s.proc.killCount).toBeLessThanOrEqual(1);

    for (const op of this.ops) {
      if (op.kind !== 'start' && op.kind !== 'resume') continue;
      const message = JSON.stringify(op.result?.error ?? '');
      if (!op.done || !message.includes('cancelled by a newer session operation')) continue;
      // Only a user's delete, kill, stop or deactivation issued after a start may cancel it;
      // an idle sweep never does.
      const canceller = this.ops.find(
        (other) =>
          other.key === op.key &&
          other.id > op.id &&
          ['delete', 'kill', 'stop', 'deactivate'].includes(other.kind)
      );
      expect(canceller, `${op.kind} #${op.id} cancelled without a user operation`).toBeDefined();
    }
    for (const idle of this.ops) {
      if (idle.kind !== 'idle' || !idle.done || idle.idleChecked) continue;
      idle.idleChecked = true;
      const before = this.ops.filter((o) => o.key === idle.key && o.id < idle.id);
      const start = before.at(-1);
      if (!start || (start.kind !== 'start' && start.kind !== 'resume')) continue;
      if (!start.done || !start.result?.success || start.result.data?.outcome === 'attached')
        continue;
      if (idle.at - start.at >= IDLE_MS) continue;
      if (this.ops.some((o) => o.key === idle.key && o.id > idle.id)) continue;
      const own = this.spawned.filter((sp) => sp.opId === start.id);
      if (own.some((sp) => sp.exitEmitted)) continue;
      // An idle sweep never evicts a session started within its idle window.
      const current = this.currentProcess(idle.key);
      expect(current?.opId, `idle sweep #${idle.id} evicted ${start.kind} #${start.id}`).toBe(
        start.id
      );
      expect(current!.proc.killCount).toBe(0);
    }

    const runtimeState = this.runtime as unknown as {
      viewSizes: Map<string, unknown>;
      sessions: Map<string, unknown>;
      launching: Set<string>;
      queuedLaunches: Map<string, unknown>;
    };
    for (const key of KEYS) {
      const held =
        runtimeState.sessions.has(key) ||
        runtimeState.launching.has(key) ||
        runtimeState.queuedLaunches.has(key);
      // (g) A size is kept only while a session or launch holds the key (no views here), and
      // then it is the last size accepted since the key's last delete.
      if (!held) {
        expect(runtimeState.viewSizes.has(key), `${key} size kept with nothing holding it`).toBe(
          false
        );
        this.viewSizes.delete(key);
      }
      expect(runtimeState.viewSizes.get(key), `${key} kept size`).toEqual(this.viewSizes.get(key));
      const last = this.lastOp(key);
      // (d) A deleted session never has a record.
      if (last && (last.kind === 'delete' || last.kind === 'kill') && last.done) {
        expect(this.list()[key], `${key} listed after ${last.kind}`).toBeUndefined();
        expect(internals.registry.get(key)).toBeUndefined();
        expect(internals.gitCredentialChannels.held.has(key)).toBe(false);
        expect(internals.promptSpills.has(key)).toBe(false);
        expect(internals.configs.has(key)).toBe(false);
      }
      // A live current session is intact: its record, registry entry, spill and channel.
      const current = this.currentProcess(key);
      const tearingDown =
        (this.runtime as unknown as { evictions: Map<string, unknown> }).evictions.has(key) ||
        (last?.kind === 'stop' && !last.done);
      if (current && !tearingDown && !current.exitEmitted && !current.proc.isExited) {
        // (h) A live PTY has the last size the view sent, whenever it was spawned.
        const size = this.viewSizes.get(key);
        if (size) {
          expect(current.proc.resizes.at(-1) ?? current.size, `${key} PTY size`).toEqual(size);
        }
        expect(current.proc.killCount, `${key} current process killed`).toBe(0);
        expect(internals.registry.get(key)?.getPid()).toBe(current.proc.getPid());
        expect(this.list()[key]?.status).toBe('running');
        const owner = this.ops.find((op) => op.id === current.opId);
        if (owner?.nonce && !this.isStale(current)) {
          expect(this.releases.get(owner.nonce) ?? 0, `${owner.nonce} released while live`).toBe(0);
        }
        for (const spill of this.spills) {
          if (spill.opId === current.opId) expect(spill.cleanups).toBe(0);
        }
        const text = internals.logs.get(key)?.source.snapshot().data.text ?? '';
        for (const match of text.matchAll(/<pid:(\d+):/g)) {
          expect(Number(match[1]), `${key} output from another process`).toBe(
            current.proc.getPid()
          );
        }
      }
    }
  }

  async step(): Promise<void> {
    const r = this.random();
    if (r < 0.32) {
      const kinds: OpKind[] = [
        'start',
        'start',
        'start',
        'resume',
        'resume',
        'delete',
        'delete',
        'kill',
        'deactivate',
        'idle',
        'idle',
        'stop',
        'resize',
        'resize',
        'resize',
      ];
      const kind = kinds[Math.floor(this.random() * kinds.length)]!;
      this.issue(kind, KEYS[Math.floor(this.random() * KEYS.length)]!);
      await settleAll();
    } else if (r < 0.78) {
      if (this.gates.length === 0) return;
      const index = Math.floor(this.random() * this.gates.length);
      const [gate] = this.gates.splice(index, 1);
      gate!.settle(gate!.canReject && this.random() < 0.2);
      await settleAll();
    } else if (r < 0.88) {
      const target = this.pickProcess();
      if (target) await this.emitFromStale(target, 'data');
    } else if (r < 0.96) {
      const target = this.pickProcess();
      if (target && !target.proc.isExited) await this.emitFromStale(target, 'exit');
    } else {
      // Time passes: respawn timers fire and sessions may age past the idle threshold.
      await this.clock.advanceBy(1 + Math.floor(this.random() * 2_500));
      vi.advanceTimersByTime(500);
      await settleAll();
    }
  }

  private pickProcess(): Spawned | undefined {
    if (this.spawned.length === 0) return undefined;
    return this.spawned[Math.floor(this.random() * this.spawned.length)];
  }

  /** Resolves every pending step (spawns succeed) and fires timers until nothing is left. */
  async quiesce(): Promise<void> {
    for (let round = 0; round < 500; round += 1) {
      await settleAll();
      if (this.gates.length > 0) {
        this.gates.shift()!.settle(false);
        continue;
      }
      // A tmux client prints once it attaches; ending its session waits for that.
      for (const s of this.spawned) if (s.key === 'k2') s.proc.emitData('');
      await settleAll();
      if (this.gates.length > 0) continue;
      if (vi.getTimerCount() > 0) {
        vi.advanceTimersByTime(500);
        continue;
      }
      if (this.ops.every((op) => op.done)) return;
    }
    throw new Error('runtime did not settle');
  }

  checkFinal(): void {
    const internals = this.internals();
    for (const key of KEYS) {
      const last = this.lastOp(key);
      if (!last) continue;
      const attached = last.result?.data?.outcome === 'attached';
      // An exit emitted on the process the last operation ended up running on legitimately
      // changes the outcome; an attach runs on an earlier operation's process.
      const exitedSince = this.spawned.some(
        (s) => s.key === key && s.exitEmitted && (attached || s.opId >= last.id)
      );
      const entry = this.list()[key];
      const registered = internals.registry.get(key);
      const held = internals.gitCredentialChannels.held.get(key);
      switch (last.kind) {
        case 'start':
        case 'resume': {
          if (exitedSince) break;
          if (last.result?.success) {
            // (e) The last start wins: it runs on its own process and channel.
            expect(entry?.status, `${key} after ${last.kind} #${last.id}`).toBe('running');
            const current = this.currentProcess(key);
            expect(current, `${key} has a process`).toBeDefined();
            expect(registered?.getPid()).toBe(current!.proc.getPid());
            expect(current!.proc.killCount).toBe(0);
            if (last.result.data?.outcome !== 'attached') {
              expect(current!.opId).toBe(last.id);
              expect(held).toBe(last.nonce);
            }
          } else {
            expect(registered, `${key} registered after failed ${last.kind}`).toBeUndefined();
            expect(held).toBeUndefined();
            expect(internals.promptSpills.has(key)).toBe(false);
            if (entry) expect(entry.status).toBe('exited');
          }
          break;
        }
        case 'delete':
        case 'kill':
          expect(entry).toBeUndefined();
          expect(registered).toBeUndefined();
          expect(held).toBeUndefined();
          expect(internals.promptSpills.has(key)).toBe(false);
          break;
        case 'idle':
          break;
        case 'deactivate':
        case 'stop':
          expect(registered).toBeUndefined();
          expect(held).toBeUndefined();
          expect(internals.promptSpills.has(key)).toBe(false);
          if (entry) expect(entry.status).toBe('exited');
          break;
      }
    }
  }

  async teardown(): Promise<void> {
    for (const key of KEYS) this.issue('delete', key);
    await this.quiesce();
    for (const key of KEYS) expect(this.list()[key]).toBeUndefined();
    await this.runtime.dispose();
    await this.quiesce();
    // (b) Every spawned process is disposed exactly once.
    for (const s of this.spawned) {
      expect(s.proc.killCount, `pid ${s.proc.getPid()} op ${s.opId}`).toBe(1);
    }
    // (c) Every prompt spill and credential channel is released exactly once.
    for (const spill of this.spills) expect(spill.cleanups, spill.id).toBe(1);
    for (const nonce of this.handedIn) expect(this.releases.get(nonce) ?? 0, nonce).toBe(1);
  }
}

describe('TuiAgentsRuntime randomized interleavings', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it(`keeps generations isolated across ${SEEDS} seeded schedules`, async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const harness = new Harness(mulberry32(seed));
      try {
        for (let i = 0; i < STEPS; i += 1) {
          await harness.step();
          harness.checkStep();
        }
        await harness.quiesce();
        harness.checkStep();
        harness.checkFinal();
        await harness.teardown();
      } catch (error) {
        const trail = harness.ops.map((op) => `${op.kind}(${op.key})#${op.id}`).join(' ');
        const procs = harness.spawned
          .map((p) => `${p.key}:pid${p.proc.getPid()}:op${p.opId}:gen${p.generation}`)
          .join(' ');
        const gens = KEYS.map((k) => `${k}=${harness.generationOf(k)}`).join(' ');
        throw new Error(
          `seed ${seed}: ${String(error)}\nops: ${trail}\nprocs: ${procs}\ngenerations: ${gens}`,
          {
            cause: error,
          }
        );
      }
    }
  }, 600_000);

  it(`preserves invariants across ${SEEDS} seeds with shared nonces, exitOnKill, gated env/trust, and command err`, async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = mulberry32(seed + 100_000);
      const gates: Array<{ canReject: boolean; settle(fail: boolean): void }> = [];
      const gate = <T>(label: string, canReject: boolean, value: () => T): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          gates.push({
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
        void run.then(() => {
          op.done = true;
        });
      };

      const quiesce = async () => {
        for (let round = 0; round < 600; round += 1) {
          await settleAll();
          if (gates.length > 0) {
            gates.shift()!.settle(false);
            continue;
          }
          // A tmux client prints once it attaches; ending its session waits for that.
          for (const s of spawned) if (s.key === 'k2') s.proc.emitData('');
          await settleAll();
          if (gates.length > 0) continue;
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
              VARIED_KEYS[Math.floor(random() * VARIED_KEYS.length)]!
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
        for (const key of VARIED_KEYS) issue('delete', key);
        await quiesce();
        for (const key of VARIED_KEYS) expect(list()[key]).toBeUndefined();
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
