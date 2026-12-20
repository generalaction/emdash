/**
 * Property (model-based): the session lifecycle agrees with a small reference model for every
 * sequence of activity, intent, eviction and sweep operations on two keys.
 *
 * Laws checked after every operation:
 * - activity: `activity(k)` equals the model's tracker for k. A key that was evicted keeps no
 *   record (a fresh snapshot) until a re-creation signal: `recordInput`, or k re-appearing in
 *   `entries()`.
 * - eviction: every `evict` settles. A user eviction runs the eviction steps once; an idle
 *   eviction runs them exactly when the key is idle at that moment.
 * - sweep: every `sweepNow` settles and deactivates exactly the listed keys that are idle, also
 *   after a sweep that finished synchronously (a throwing `beforeSweep` with nothing listed).
 * - intents: after `drainIntents()` every queued write has finished, and the store holds what
 *   the last write per key says (writes per key apply in call order), with store latencies
 *   chosen by the generator.
 *
 * Guards (each shown to fail when the defect is put back):
 * - 76eaba3c74 (#2833) an evicted key's activity record survived and was recreated by stragglers
 * - 845fadc446 (#3496) an aborted idle evict blocked every later eviction of the key
 * - 20fdad7a72 (#3496) a sweep that finished synchronously blocked every later sweep
 * - 0718300fc7 (#3364) shutdown did not wait for pending intent writes (mutation: drain returns
 *   at once)
 */
import { noopLogger } from '@emdash/shared/logger';
import { createManualClock } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createMemorySessionIntentStore,
  type SessionIntentStore,
} from '#services/session-intents/api';
import { ACTIVITY_OUTPUT_THROTTLE_MS, type ActivityFields } from '#services/session-lifecycle/api';
import { createSessionLifecycle } from './session-lifecycle';

const IDLE_MS = 50;
const KEYS = ['a', 'b'] as const;
type Key = (typeof KEYS)[number];
type Stored = { status: 'active' | 'suspended'; v: number } | null;

type Tracker = ActivityFields;

type Model = {
  now: number;
  entries: Set<Key>;
  trackers: Map<Key, Tracker>;
  tombstones: Set<Key>;
  busy: Map<Key, boolean>;
  version: Map<Key, number>;
  stored: Map<Key, Stored>;
};

function fresh(now: number): Tracker {
  return { lastInputAt: null, lastOutputAt: null, attachedClients: 0, detachedAt: now };
}

/** Mirrors `reviveTombstoned` + `trackerFor`: null means the signal is dropped. */
function tracker(m: Model, k: Key, signal: 'input' | 'passive'): Tracker | null {
  if (m.tombstones.has(k)) {
    if (signal === 'passive' && !m.entries.has(k)) return null;
    m.tombstones.delete(k);
  }
  let t = m.trackers.get(k);
  if (!t) {
    t = fresh(m.now);
    m.trackers.set(k, t);
  }
  return t;
}

function activity(m: Model, k: Key): Tracker {
  const t = tracker(m, k, 'passive');
  return t ? { ...t } : fresh(m.now);
}

function idle(m: Model, k: Key): boolean {
  const a = activity(m, k);
  if (m.busy.get(k)) return false;
  const inputIdle = a.lastInputAt === null || m.now - a.lastInputAt > IDLE_MS;
  const outputIdle = a.lastOutputAt === null || m.now - a.lastOutputAt > IDLE_MS;
  return inputIdle && outputIdle;
}

class Real {
  readonly clock = createManualClock(0);
  readonly steps: Key[] = [];
  readonly deactivations: Key[] = [];
  readonly store: SessionIntentStore & Pick<MemoryStore, 'snapshot'>;
  entries = new Set<Key>();
  busy = new Map<Key, boolean>();
  version = new Map<Key, number>();
  throwBeforeSweep = false;
  pendingWrites = 0;
  /** Intent writes enqueued since the last drain, and the longest store delay a write can take. */
  writesSinceDrain = 0;
  readonly maxLatency: number;
  readonly lifecycle;

  constructor(latencies: number[]) {
    const memory = createMemorySessionIntentStore({ now: () => 0 });
    this.maxLatency = Math.max(0, ...latencies);
    let i = 0;
    const delay = async () => {
      const n = latencies.length ? latencies[i++ % latencies.length] : 0;
      for (let j = 0; j < n; j += 1) await Promise.resolve();
    };
    const tracked =
      <A extends unknown[], R>(f: (...a: A) => Promise<R>) =>
      async (...a: A): Promise<R> => {
        this.pendingWrites += 1;
        try {
          await delay();
          return await f(...a);
        } finally {
          this.pendingWrites -= 1;
        }
      };
    this.store = {
      list: memory.list,
      snapshot: memory.snapshot,
      saveActive: tracked(memory.saveActive),
      markSuspended: tracked(memory.markSuspended),
      saveIntentState: tracked(memory.saveIntentState),
      remove: tracked(memory.remove),
    };
    this.lifecycle = createSessionLifecycle({
      name: 'PropertyRuntime',
      logger: noopLogger,
      clock: this.clock,
      idlePolicy: { kind: 'idle-after', outputMs: IDLE_MS, inputMs: IDLE_MS },
      sweepIntervalMs: 1_000_000,
      beforeSweep: () => {
        if (this.throwBeforeSweep) throw new Error('beforeSweep failed');
      },
      entries: () => this.entries,
      snapshot: (key) => ({ running: true, busy: this.busy.get(key as Key) ?? false }),
      deactivate: (key) => {
        this.deactivations.push(key as Key);
      },
      evictSteps: [
        {
          name: 'step',
          run: async (key) => {
            this.steps.push(key as Key);
            await Promise.resolve();
          },
        },
      ],
      conversation: {
        intents: this.store,
        activePayload: (key) => ({ payload: { v: this.version.get(key as Key) ?? 0 } }),
      },
    });
  }
}
type MemoryStore = ReturnType<typeof createMemorySessionIntentStore>;

/** Microtasks one queued intent write may take beyond its store delay (queue hand-off, awaits). */
const WRITE_OVERHEAD_TICKS = 25;
const BASE_TICKS = 500;

/**
 * Settles `p` within `limit` microtasks or fails: a lifecycle operation must never hang. The
 * limit for a drain grows with the writes it has to wait for, which run one after another per key.
 */
async function settles<T>(p: Promise<T>, what: string, limit = BASE_TICKS): Promise<T> {
  let done = false;
  const out = p.then((v) => {
    done = true;
    return v;
  });
  for (let i = 0; i < limit && !done; i += 1) await Promise.resolve();
  if (!done) throw new Error(`${what} never settled`);
  return out;
}

type World = { m: Model; trail: string[] };
type Op = {
  label: string;
  run(w: World, r: Real): Promise<void>;
};

function check(w: World, r: Real): void {
  const trail = w.trail.join(' → ');
  for (const k of KEYS) {
    expect(r.lifecycle.activity(k), `activity(${k}): ${trail}`).toEqual(activity(w.m, k));
  }
}

const drainOp: Op = {
  label: 'drain',
  async run(w, r) {
    const limit = BASE_TICKS + r.writesSinceDrain * (r.maxLatency + WRITE_OVERHEAD_TICKS);
    await settles(r.lifecycle.drainIntents(), 'drainIntents', limit);
    r.writesSinceDrain = 0;
    const trail = w.trail.join(' → ');
    expect(r.pendingWrites, `pending writes after drain: ${trail}`).toBe(0);
    const actual = new Map(r.store.snapshot().map((i) => [i.conversationId, i] as const));
    for (const k of KEYS) {
      const want = w.m.stored.get(k) ?? null;
      const got = actual.get(k);
      if (want === null) expect(got, `intent ${k}: ${trail}`).toBeUndefined();
      else
        expect(
          { status: got?.status, v: (got?.payload as { v: number } | undefined)?.v },
          `intent ${k}: ${trail}`
        ).toEqual({ status: want.status, v: w.m.version.get(k) ?? 0 });
    }
  },
};

const ops: Array<fc.Arbitrary<Op>> = [
  fc.constantFrom(...KEYS).map((k) => ({
    label: `register(${k})`,
    async run(w, r) {
      w.m.entries.add(k);
      r.entries.add(k);
    },
  })),
  fc.constantFrom(...KEYS).map((k) => ({
    label: `unregister(${k})`,
    async run(w, r) {
      w.m.entries.delete(k);
      r.entries.delete(k);
    },
  })),
  fc.constantFrom(...KEYS).map((k) => ({
    label: `recordInput(${k})`,
    async run(w, r) {
      tracker(w.m, k, 'input')!.lastInputAt = w.m.now;
      r.lifecycle.recordInput(k);
    },
  })),
  fc.constantFrom(...KEYS).map((k) => ({
    label: `recordOutput(${k})`,
    async run(w, r) {
      const t = tracker(w.m, k, 'passive');
      if (t && (t.lastOutputAt === null || w.m.now - t.lastOutputAt >= ACTIVITY_OUTPUT_THROTTLE_MS))
        t.lastOutputAt = w.m.now;
      r.lifecycle.recordOutput(k);
    },
  })),
  fc.constantFrom(...KEYS).map((k) => ({
    label: `attach(${k})`,
    async run(w, r) {
      const t = tracker(w.m, k, 'passive');
      if (t) {
        t.attachedClients += 1;
        t.detachedAt = null;
      }
      r.lifecycle.attach(k);
    },
  })),
  fc.constantFrom(...KEYS).map((k) => ({
    label: `detach(${k})`,
    async run(w, r) {
      const t = tracker(w.m, k, 'passive');
      if (t) {
        t.attachedClients = Math.max(0, t.attachedClients - 1);
        if (t.attachedClients === 0) t.detachedAt = w.m.now;
      }
      r.lifecycle.detach(k);
    },
  })),
  fc.constantFrom(10, 40, 100).map((ms) => ({
    label: `tick(${ms})`,
    async run(w, r) {
      w.m.now += ms;
      await r.clock.advanceBy(ms);
    },
  })),
  fc.tuple(fc.constantFrom(...KEYS), fc.boolean()).map(([k, busy]) => ({
    label: `busy(${k},${busy})`,
    async run(w, r) {
      w.m.busy.set(k, busy);
      r.busy.set(k, busy);
    },
  })),
  fc.constantFrom(...KEYS).map((k) => ({
    label: `saveIntent(${k})`,
    async run(w, r) {
      const v = (w.m.version.get(k) ?? 0) + 1;
      w.m.version.set(k, v);
      r.version.set(k, v);
      // The payload is read when the queued write runs, which is after this call: the last one.
      w.m.stored.set(k, { status: 'active', v });
      r.lifecycle.saveIntent(k);
      r.writesSinceDrain += 1;
    },
  })),
  fc.constantFrom(...KEYS).map((k) => ({
    label: `end(${k})`,
    async run(w, r) {
      const s = w.m.stored.get(k);
      if (s) w.m.stored.set(k, { ...s, status: 'suspended' });
      r.lifecycle.end(k, 'ended');
      r.writesSinceDrain += 1;
    },
  })),
  fc
    .tuple(
      fc.constantFrom(...KEYS),
      fc.constantFrom('user', 'idle'),
      fc.constantFrom('suspend', 'remove', 'keep') as fc.Arbitrary<'suspend' | 'remove' | 'keep'>
    )
    .map(([k, cause, intent]) => ({
      label: `evict(${k},${cause},${intent})`,
      async run(w, r) {
        const runs = cause === 'user' || idle(w.m, k);
        const before = r.steps.filter((s) => s === k).length;
        await settles(r.lifecycle.evict(k, { cause, intent }), `evict(${k})`);
        const after = r.steps.filter((s) => s === k).length;
        expect(after - before, `evict steps: ${w.trail.join(' → ')}`).toBe(runs ? 1 : 0);
        if (!runs) return;
        if (intent !== 'keep') r.writesSinceDrain += 1;
        w.m.trackers.delete(k);
        w.m.tombstones.add(k);
        const s = w.m.stored.get(k) ?? null;
        if (intent === 'suspend' && s) w.m.stored.set(k, { ...s, status: 'suspended' });
        if (intent === 'remove') w.m.stored.set(k, null);
      },
    })),
  fc.boolean().map((throwSync) => ({
    label: `sweep(${throwSync ? 'throwing beforeSweep' : 'ok'})`,
    async run(w, r) {
      const due = [...r.entries].filter((k) => idle(w.m, k));
      r.throwBeforeSweep = throwSync;
      const before = r.deactivations.length;
      await settles(r.lifecycle.sweepNow(), 'sweep');
      r.throwBeforeSweep = false;
      expect(r.deactivations.slice(before), `sweep: ${w.trail.join(' → ')}`).toEqual(due);
    },
  })),
  fc.constant(null).map(() => ({ ...drainOp })),
];

/** Indexes of `evict` and `sweep` in `ops`: drawn twice as often, they are what the laws are about. */
const EVICT_AND_SWEEP = new Set([ops.length - 3, ops.length - 2]);

/** One lifecycle operation as a fast-check command: apply it to model and lifecycle, compare. */
class LifecycleCommand implements fc.AsyncCommand<World, Real> {
  constructor(readonly op: Op) {}

  check(): boolean {
    return true;
  }

  async run(w: World, r: Real): Promise<void> {
    w.trail.push(this.op.label);
    await this.op.run(w, r);
    check(w, r);
  }

  toString(): string {
    return this.op.label;
  }
}

const commands = fc.commands(
  [...ops, ...ops.filter((_, i) => EVICT_AND_SWEEP.has(i))].map((op) =>
    op.map((o) => new LifecycleCommand(o))
  ),
  { maxCommands: 40, size: '+1' }
);

describe('session lifecycle against a reference model', () => {
  it('keeps activity, eviction, sweep and intent laws for any operation sequence', async () => {
    await fc.assert(
      fc.asyncProperty(
        commands,
        fc.array(fc.nat({ max: 40 }), { minLength: 1, maxLength: 8 }),
        async (cmds, latencies) => {
          const r = new Real(latencies);
          const w: World = {
            m: {
              now: 0,
              entries: new Set(),
              trackers: new Map(),
              tombstones: new Set(),
              busy: new Map(),
              version: new Map(),
              stored: new Map(),
            },
            trail: [],
          };
          try {
            await fc.asyncModelRun(() => ({ model: w, real: r }), cmds);
            // Every run ends with a drain, so the intent-write law is always checked.
            await new LifecycleCommand(drainOp).run(w, r);
          } finally {
            r.lifecycle.dispose();
          }
        }
      )
    );
  });
});
