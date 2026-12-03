/**
 * Property: the TUI runtime stays live and releases what it holds when its dependencies hang or
 * fail, and does nothing after it is disposed.
 *
 * Random operation sequences (weighted; not `fc.commands`) over two conversations, one of them
 * tmux-backed, with a prompt-file removal that may never settle, a tmux server that may never
 * answer, and spawns that may fail. Operations: start, resume, two starts at once, stop, delete, kill, workspace
 * deactivation, a clean process exit, a crash (optionally with the respawn's spawn failing),
 * time passing, and dispose (which ends the sequence). Time is fake; after the sequence it is
 * advanced until every operation has settled and no timer is left but the lifecycle's repeating
 * idle sweep (which only `dispose` stops, and which never evicts under the default `always`
 * policy); a drain in which no operation settles for `DRAIN_STALL_MS` of fake time fails the
 * case:
 *   (live)     every operation settles once the runtime's bounded waits have elapsed;
 *   (dispose)  no process is spawned after `dispose`, whatever launches were queued;
 *   (channels) every credential channel handed in is released at most once; once nothing runs
 *              for the non-tmux conversation, all of its channels are released; after every
 *              conversation is deleted, every channel is released exactly once.
 *
 * Guards (fixes the randomized interleaving test does not catch when reverted):
 *   a6a01b1a3b  (#3563) a prompt-file removal that never settles hung delete and restart
 *   347d332314  (#3556) starts queued behind a launch still ran after dispose
 *   e2dd02c602  (#3496) a hung tmux server wedged a stop and every restart behind it
 *   948b0c6a5a  (#3371) a respawn or fallback that failed to spawn kept its credential channel
 */
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { TuiAgentStartInput } from '#runtimes/tui-agents/api';
import type { AgentPluginHost, ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import type { IExecutionContext } from '#services/exec/api';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { TuiAgentsRuntime } from './runtime';

const KEYS = ['k1', 'k2'] as const;
type Key = (typeof KEYS)[number];

const NUM_RUNS = fc.readConfigureGlobal().numRuns ?? 100;
const TIMEOUT_MS = Math.max(15_000, 30 * NUM_RUNS);
/**
 * Fake time a drain may go without an operation settling (or, once all have, without its last
 * timer firing). An operation waits at most a few 5 s bounds in a row (the prompt file, the tmux
 * server) once those queued ahead of it have settled; the longest stretch seen over 6,000 cases
 * on six seeds was 15 s.
 */
const DRAIN_STALL_MS = 30_000;

type World = {
  runtime: TuiAgentsRuntime;
  spawner: FakePtySpawner;
  pending: Array<{ settled: boolean }>;
  released: Map<string, number>;
  handedBy: Map<string, Key>;
  failNextSpawn: boolean;
  nextNonce: number;
  /** Processes spawned when `dispose` was called, once it has been. */
  spawnedAtDispose?: number;
  /** Live timers scheduled through the runtime's clock: only the lifecycle's idle sweep. */
  sweepTimers: number;
};

/**
 * System timers (fake here) that count what is scheduled through them. The runtime schedules
 * through its clock only the lifecycle's idle sweep, which reschedules itself until `dispose`.
 */
function sweepCountingClock(world: World): Clock {
  return {
    now: () => systemClock.now(),
    schedule(delayMs, callback, options) {
      let live = true;
      const end = () => {
        if (live) world.sweepTimers -= 1;
        live = false;
      };
      world.sweepTimers += 1;
      const handle = systemClock.schedule(
        delayMs,
        () => {
          end();
          callback();
        },
        options
      );
      return {
        get active() {
          return handle.active;
        },
        dispose() {
          end();
          handle.dispose();
        },
      };
    },
    // Not the sweep: a sleep is bounded work the drain waits for, like any other timer.
    sleep: (delayMs, options) => systemClock.sleep(delayMs, options),
  };
}

/**
 * Lets every pending microtask chain finish: one event-loop turn (setImmediate is not faked).
 * Process events (data, exit) from a real PTY arrive as separate tasks, never between two
 * microtasks of a launch, so commands are applied only at such boundaries.
 */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function track(world: World, p: Promise<unknown>): void {
  const entry = { settled: false };
  world.pending.push(entry);
  void p.finally(() => (entry.settled = true));
}

function input(world: World, key: Key, resume: boolean): TuiAgentStartInput {
  const nonce = `n${world.nextNonce++}`;
  world.handedBy.set(nonce, key);
  return {
    conversationId: key,
    providerId: 'test',
    cwd: `/workspace/${key}`,
    sessionId: resume ? `provider-${key}` : null,
    model: null,
    initialPrompt: 'do it',
    cols: 80,
    rows: 24,
    gitCredentials: {
      mode: 'effective-account',
      channel: { port: 1, nonce },
      hosts: ['github.com'],
    },
    ...(key === 'k2' ? { tmux: { identity: 'identity-k2' } } : {}),
  };
}

type Op =
  | { kind: 'start' | 'resume' | 'stop' | 'delete' | 'kill' | 'deactivate' | 'exit'; key: Key }
  | { kind: 'startTwice'; key: Key; thenDispose: boolean }
  | { kind: 'crash'; key: Key; respawnFails: boolean }
  | { kind: 'time'; ms: number }
  | { kind: 'dispose' };

function live(world: World, key: Key) {
  return world.spawner.processes.filter(
    (p, i) => !p.isExited && world.spawner.specs[i]!.cwd === `/workspace/${key}`
  );
}

/** The non-tmux conversation holds no channel once nothing runs for it. */
function checkIdleChannels(world: World): void {
  if (live(world, 'k1').length > 0) return;
  for (const [nonce, k] of world.handedBy) {
    if (k === 'k1') {
      expect(world.released.get(nonce) ?? 0, `${nonce} held with no process`).toBe(1);
    }
  }
}

async function apply(world: World, op: Op): Promise<void> {
  const r = world.runtime;
  switch (op.kind) {
    case 'start':
      track(world, r.startSession(input(world, op.key, false)));
      break;
    case 'resume':
      track(world, r.resumeSession(input(world, op.key, true)));
      break;
    case 'startTwice':
      // Two views hydrating the same conversation: the second start queues behind the first.
      track(world, r.startSession(input(world, op.key, false)));
      track(world, r.startSession(input(world, op.key, false)));
      if (op.thenDispose) {
        // ...and the worker shuts down while the second start is still queued.
        world.spawnedAtDispose = world.spawner.processes.length;
        track(world, r.dispose());
      }
      break;
    case 'stop':
      track(world, r.stopSession(op.key));
      break;
    case 'delete':
      track(world, r.deleteSession(op.key));
      break;
    case 'kill':
      track(world, r.killSession(op.key));
      break;
    case 'deactivate':
      track(world, r.deactivateSession(op.key, 'workspace-deactivated'));
      break;
    case 'exit':
      live(world, op.key).at(-1)?.emitExit({ exitCode: 0, signal: null });
      break;
    case 'crash':
      // An unexpected exit makes the runtime respawn; the respawn's spawn may fail.
      if (op.respawnFails) world.failNextSpawn = true;
      live(world, op.key).at(-1)?.emitExit({ exitCode: 1, signal: null });
      // Let the respawn (500 ms later) and its bounded clean-up (5 s each for the prompt file
      // and tmux) run, then check the idle-channel law right away.
      await vi.advanceTimersByTimeAsync(11_000);
      await flush();
      if (world.pending.every((p) => p.settled)) checkIdleChannels(world);
      break;
    case 'time':
      await vi.advanceTimersByTimeAsync(op.ms);
      break;
    case 'dispose':
      world.spawnedAtDispose = world.spawner.processes.length;
      track(world, r.dispose());
      break;
  }
  await flush();
}

/**
 * Advances fake time until every operation has settled and no timer is left but the idle sweep;
 * fails if `DRAIN_STALL_MS` pass with no operation settling.
 */
async function drain(world: World): Promise<void> {
  let unsettledBefore = -1;
  let stalled = 0;
  for (;;) {
    await flush();
    const unsettled = world.pending.filter((p) => !p.settled).length;
    const timers = vi.getTimerCount() - world.sweepTimers;
    if (unsettled === 0 && timers === 0) return;
    stalled = unsettled === unsettledBefore ? stalled + 1_000 : 0;
    unsettledBefore = unsettled;
    if (stalled > DRAIN_STALL_MS) {
      throw new Error(
        `not drained: no operation settled for ${DRAIN_STALL_MS} ms; ${unsettled} still ` +
          `pending after their bounded waits, ${timers} timers besides the idle sweep`
      );
    }
    await vi.advanceTimersByTimeAsync(1_000);
  }
}

const key = fc.constantFrom<Key>(...KEYS);
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: key.map((k) => ({ kind: 'start' as const, key: k })) },
  { weight: 2, arbitrary: key.map((k) => ({ kind: 'resume' as const, key: k })) },
  {
    weight: 3,
    arbitrary: fc
      .tuple(key, fc.integer({ min: 0, max: 3 }))
      .map(([k, n]) => ({ kind: 'startTwice' as const, key: k, thenDispose: n === 0 })),
  },
  {
    weight: 4,
    arbitrary: fc
      .tuple(fc.constantFrom('stop', 'delete', 'kill', 'deactivate') as fc.Arbitrary<'stop'>, key)
      .map(([kind, k]) => ({ kind, key: k })),
  },
  { weight: 2, arbitrary: key.map((k) => ({ kind: 'exit' as const, key: k })) },
  {
    weight: 4,
    arbitrary: fc
      // Mostly the non-tmux conversation: only it respawns after a crash.
      .tuple(fc.constantFrom<Key>('k1', 'k1', 'k2'), fc.integer({ min: 0, max: 2 }))
      .map(([k, n]) => ({ kind: 'crash' as const, key: k, respawnFails: n > 0 })),
  },
  {
    weight: 2,
    arbitrary: fc.integer({ min: 1, max: 7_000 }).map((ms) => ({ kind: 'time' as const, ms })),
  },
  { weight: 1, arbitrary: fc.constant({ kind: 'dispose' as const }) }
);

async function runTrace(ops: readonly Op[], spillHangs: boolean, tmuxHangs: boolean) {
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
  const exec = {
    root: '',
    supportsLocalSpawn: true,
    exec: () => (tmuxHangs ? new Promise(() => {}) : Promise.resolve({ stdout: '', stderr: '' })),
    execStreaming: async () => ({ exitCode: 0 }),
    dispose: () => undefined,
  } as unknown as IExecutionContext;
  const spawner = new FakePtySpawner({ exitOnKill: false });
  const world = {
    spawner,
    pending: [],
    released: new Map(),
    handedBy: new Map(),
    failNextSpawn: false,
    nextNonce: 0,
    sweepTimers: 0,
  } as unknown as World;
  const spawn = spawner.spawn.bind(spawner);
  spawner.spawn = (spec) => {
    if (world.failNextSpawn) {
      world.failNextSpawn = false;
      throw new Error('spawn failed');
    }
    return spawn(spec);
  };
  world.runtime = new TuiAgentsRuntime({
    agentHost,
    clock: sweepCountingClock(world),
    env: async () => ({ PATH: '/bin', SHELL: '/bin/sh' }),
    exec,
    intents: createMemorySessionIntentStore(),
    spawner,
    platform: 'linux',
    logger: noopLogger,
    spillPrompt: async (prompt) => ({
      spilled: true,
      prompt: `read ${prompt.length}`,
      cleanup: () => (spillHangs ? new Promise<void>(() => {}) : Promise.resolve()),
    }),
    releaseGitCredentialChannel: async (nonce) => {
      world.released.set(nonce, (world.released.get(nonce) ?? 0) + 1);
    },
  });
  const atMostOnce = () => {
    for (const [nonce, count] of world.released) {
      expect(count, `${nonce} released twice`).toBeLessThanOrEqual(1);
    }
  };

  for (const o of ops) {
    await apply(world, o);
    atMostOnce();
    if (world.spawnedAtDispose !== undefined) break;
  }
  // (live) `drain` fails unless every operation settles within its bounded waits.
  await drain(world);
  if (world.spawnedAtDispose !== undefined) {
    // (dispose) nothing was spawned after dispose.
    expect(spawner.processes.length, 'spawned after dispose').toBe(world.spawnedAtDispose);
    return;
  }
  // (channels) the non-tmux conversation holds no channel once nothing runs for it.
  checkIdleChannels(world);
  // (channels) deleting every conversation releases every channel exactly once.
  for (const k of KEYS) track(world, world.runtime.deleteSession(k));
  await drain(world);
  atMostOnce();
  for (const nonce of world.handedBy.keys()) {
    expect(world.released.get(nonce) ?? 0, `${nonce} released`).toBe(1);
  }
  track(world, world.runtime.dispose());
  await drain(world);
}

describe('TuiAgentsRuntime with hostile dependencies (property)', () => {
  it(
    'stays live, spawns nothing after dispose, and releases every channel once',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(op, { maxLength: 18 }),
          fc.boolean(),
          fc.boolean(),
          async (ops, spillHangs, tmuxHangs) => {
            // Fake timers live only inside one run, so fast-check's own timers stay real.
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            try {
              await runTrace(ops, spillHangs, tmuxHangs);
            } finally {
              vi.clearAllTimers();
              vi.useRealTimers();
            }
          }
        ),
        { interruptAfterTimeLimit: TIMEOUT_MS * 0.8, markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});
