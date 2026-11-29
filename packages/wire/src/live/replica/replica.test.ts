import { ok } from '@emdash/shared';
import { createManualClock } from '@emdash/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { LiveUpdate } from '../../api/channel';
import type { LiveClientHandle, LiveModelClientHandle } from '../../api/client';
import { defineContract, liveModel, liveState, mutation } from '../../api/define';
import { expose } from '../../state/bridge/expose';
import { cell, snapshot } from '../../state/core';
import { createTestWire } from '../../testing';
import { LiveStateSource } from '../state/source';
import type { ReplicaInstance } from './instance';
import type { LiveModelProvider } from './provider';
import { createLiveModelReplicaCache } from './replica';

const keySchema = z.object({ id: z.string() });
const stateSchema = z.object({ count: z.number() });

const api = defineContract({
  counter: liveModel({
    key: keySchema,
    states: {
      state: liveState({ data: stateSchema }),
    },
    mutations: {
      bump: mutation({
        input: z.object({}),
        data: stateSchema,
        error: z.string(),
      }),
    },
  }),
});

function counterSource(initial: { count: number }) {
  const state = cell(initial);
  const provider = expose(
    api.counter,
    { state: () => state },
    {
      mutations: {
        async bump(context) {
          let count = 0;
          const revision = state.update(
            (previous) => {
              count = previous.count + 1;
              return { count };
            },
            { mutationIds: [context.mutationId] }
          );
          await context.observed('state', revision);
          return ok({ count });
        },
      },
    }
  );
  return { state, provider };
}

describe('createLiveModelReplicaCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('exposes local replica state through acquired leases', async () => {
    const key = { id: 'local' };
    const { provider } = counterSource({ count: 0 });
    const upstream = createTestWire(api, { counter: provider }).client;
    const replica = createLiveModelReplicaCache(api.counter, upstream.counter);

    expect(replica.peek(key)).toBeUndefined();
    const lease = replica.acquire(key);
    const instance = await lease.ready();

    expect(instance.key).toEqual(key);
    expect(instance.states.state.current()).toEqual({ count: 0 });
    expect(replica.peek(key)).toBe(instance);

    await lease.release();
    await replica.dispose();
  });

  it('serves cached replica state and re-anchors mutation cursors', async () => {
    const key = { id: 'demo' };
    const { state, provider } = counterSource({ count: 0 });
    const upstream = createTestWire(api, { counter: provider }).client;
    const replica = createLiveModelReplicaCache(api.counter, upstream.counter, { lingerMs: 100 });
    // Replica caches are not controller impls; serving one downstream takes an
    // explicit LiveModelProvider adapter.
    const replicaProvider: LiveModelProvider<typeof api.counter> = {
      kind: 'liveModelProvider',
      contract: replica.contract,
      resolveState: (key, name) => replica.resolveState(key, name),
      runMutation: (name, envelope) => replica.runMutation(name, envelope),
    };
    const downstream = createTestWire(api, { counter: replicaProvider }).client;
    const downstreamReplica = createLiveModelReplicaCache(api.counter, downstream.counter);
    const downstreamLease = downstreamReplica.acquire(key);
    const counter = await downstreamLease.ready();

    const invocation = await counter.mutations.bump({});
    await invocation.settled;

    expect(counter.states.state.current()).toEqual({ count: 1 });
    expect(snapshot(state).value).toEqual({ count: 1 });

    await downstreamLease.release();
    await downstreamReplica.dispose();
    await replica.dispose();
  });

  it('omits settled metadata when cursor translation completes', async () => {
    const key = { id: 'settled' };
    const { provider } = counterSource({ count: 0 });
    const upstream = createTestWire(api, { counter: provider }).client;
    const replica = createLiveModelReplicaCache(api.counter, upstream.counter);
    const lease = replica.acquire(key);
    const counter = await lease.ready();

    const invocation = await counter.mutations.bump({});
    await invocation.settled;

    expect(invocation.result.success).toBe(true);
    if (invocation.result.success) {
      expect(Object.hasOwn(invocation.result.data, 'settled')).toBe(false);
    }

    await lease.release();
    await replica.dispose();
  });

  it('resolves committed mutations with settled: false when translation times out', async () => {
    const key = { id: 'timeout' };
    const clock = createManualClock();
    const cursorTranslationTimeout = vi.fn();

    const stateHandle: LiveClientHandle<{ count: number }> = {
      topic: 'counter/state',
      snapshot: async () => ({ generation: 1, sequence: 0, timestamp: 0, data: { count: 0 } }),
      // Never pushes updates, so the replica can never reach the mutation cursor.
      attach: async () => () => {},
      asLiveSource() {
        throw new Error('unused in this test');
      },
    };
    const group = {
      kind: 'liveModelClientHandle',
      def: api.counter,
      state: () => stateHandle,
      mutate: async () =>
        ok({
          data: { count: 1 },
          cursors: [
            { model: api.counter.states.state.id, key, cursor: { generation: 1, sequence: 3 } },
          ],
        }),
    } as unknown as LiveModelClientHandle<typeof api.counter>;

    const replica = createLiveModelReplicaCache(api.counter, group, {
      clock,
      instrumentation: { cursorTranslationTimeout },
    });
    const lease = replica.acquire(key);
    const counter = await lease.ready();

    const invocationPromise = counter.mutations.bump({}, { mutationId: 'mutation-1' });
    await clock.advanceBy(0);
    await clock.advanceBy(15_000);
    const invocation = await invocationPromise;

    expect(invocation.result.success).toBe(true);
    if (invocation.result.success) {
      expect(invocation.result.data.settled).toBe(false);
      expect(invocation.result.data.data).toEqual({ count: 1 });
      // Translation still yields a best-effort local cursor for the entry.
      expect(invocation.result.data.cursors).toHaveLength(1);
      expect(invocation.result.data.cursors[0].cursor.sequence).toBe(3);
    }
    expect(cursorTranslationTimeout).toHaveBeenCalledWith(
      expect.objectContaining({ model: api.counter.states.state.id, mutationId: 'mutation-1' })
    );

    await clock.advanceBy(15_000);
    await invocation.settled;

    await lease.release();
    await replica.dispose();
  });

  it('keeps warm instances visible through peek during retention', async () => {
    vi.useFakeTimers();
    const key = { id: 'retained' };
    const { provider } = counterSource({ count: 0 });
    const upstream = createTestWire(api, { counter: provider }).client;
    const replica = createLiveModelReplicaCache(api.counter, upstream.counter, { lingerMs: 50 });
    const lease = replica.acquire(key);
    const instance = await lease.ready();

    await lease.release();
    await vi.advanceTimersByTimeAsync(49);
    expect(replica.peek(key)).toBe(instance);

    await vi.advanceTimersByTimeAsync(1);
    expect(replica.peek(key)).toBeUndefined();

    await replica.dispose();
  });
});

/**
 * An upstream that hands the replica exactly what a stateless relay (such as
 * the desktop main process) passes through: the owning source's own cursors.
 */
function controllableUpstream(initialGeneration = 1) {
  let source = new LiveStateSource<{ count: number }>({ count: 0 }, initialGeneration);
  const pushes = new Set<(update: LiveUpdate) => void>();
  const reattaches = new Set<() => void>();
  let dropUpdates = false;
  const relay = (update: LiveUpdate) => {
    if (dropUpdates) return;
    for (const push of pushes) push(update);
  };
  let unsubscribe = source.subscribe(relay);
  const stateHandle: LiveClientHandle<{ count: number }> = {
    topic: 'counter/state',
    snapshot: async () => source.snapshot(),
    attach: async (push, options) => {
      pushes.add(push);
      if (options?.onReattach) reattaches.add(options.onReattach);
      return () => {
        pushes.delete(push);
        if (options?.onReattach) reattaches.delete(options.onReattach);
      };
    },
    asLiveSource() {
      throw new Error('unused in this test');
    },
  };
  const control = {
    beforeResult: undefined as (() => void) | undefined,
    /** A dropped connection that reattached: the stream continues in the same generation. */
    reconnect() {
      for (const reattach of reattaches) reattach();
    },
    /** The owning process restarted: same state, new generation, reattach. */
    restart(generation: number) {
      unsubscribe();
      source = new LiveStateSource(structuredClone(source.snapshot().data), generation);
      unsubscribe = source.subscribe(relay);
      dropUpdates = false;
      control.reconnect();
    },
    dropNextUpdates() {
      dropUpdates = true;
    },
    current: () => source.snapshot().data,
  };
  const group = {
    kind: 'liveModelClientHandle',
    def: api.counter,
    state: () => stateHandle,
    mutate: async (_name: string, envelope: { key: unknown; mutationId: string }) => {
      const cursor = source.produce(
        (draft) => {
          draft.count += 1;
        },
        { mutationIds: [envelope.mutationId] }
      );
      const count = source.snapshot().data.count;
      control.beforeResult?.();
      await Promise.resolve();
      return ok({
        data: { count },
        cursors: [{ model: api.counter.states.state.id, key: envelope.key, cursor }],
      });
    },
  } as unknown as LiveModelClientHandle<typeof api.counter>;
  return { group, control };
}

/** Settles `promise` in event-loop turns only; manual time never moves. */
async function withoutTime<T>(promise: Promise<T>): Promise<T | 'pending'> {
  let outcome: { value: T } | undefined;
  void promise.then((value) => (outcome = { value }));
  for (let turn = 0; turn < 50 && !outcome; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return outcome ? outcome.value : 'pending';
}

async function mutateAndSettle(counter: ReplicaInstance<typeof api.counter>) {
  const invocation = await withoutTime(counter.mutations.bump({}));
  if (invocation === 'pending') return 'pending' as const;
  const settled = await withoutTime(invocation.settled);
  if (settled === 'pending') return 'pending' as const;
  return invocation.result.success && invocation.result.data.settled !== false
    ? ('settled' as const)
    : ('unsettled' as const);
}

describe('settling mutations after the replica reseeded', () => {
  async function start(initialGeneration = 1) {
    const clock = createManualClock();
    const { group, control } = controllableUpstream(initialGeneration);
    const replica = createLiveModelReplicaCache(api.counter, group, { clock });
    const lease = replica.acquire({ id: 'reseed' });
    const counter = await lease.ready();
    return {
      clock,
      control,
      counter,
      async dispose() {
        await lease.release();
        await replica.dispose();
      },
    };
  }

  it('settles promptly after an explicit refresh', async () => {
    const { counter, dispose } = await start();
    expect(await mutateAndSettle(counter)).toBe('settled');
    await counter.states.state.refresh();

    expect(await mutateAndSettle(counter)).toBe('settled');
    expect(counter.states.state.current()).toEqual({ count: 2 });
    await dispose();
  });

  it('settles promptly after a reconnect resynced the same generation', async () => {
    const { control, counter, dispose } = await start();
    expect(await mutateAndSettle(counter)).toBe('settled');
    control.reconnect();
    await withoutTime(counter.states.state.refresh());

    expect(await mutateAndSettle(counter)).toBe('settled');
    expect(counter.states.state.current()).toEqual({ count: 2 });
    await dispose();
  });

  it('settles two mutations in flight at once on their own updates', async () => {
    const { counter, dispose } = await start();
    expect(await mutateAndSettle(counter)).toBe('settled');
    await counter.states.state.refresh();

    const both = await withoutTime(
      Promise.all([mutateAndSettle(counter), mutateAndSettle(counter)])
    );
    expect(both).toEqual(['settled', 'settled']);
    expect(counter.states.state.current()).toEqual({ count: 3 });
    await dispose();
  });

  it('settles a mutation that races a resync', async () => {
    const { counter, dispose } = await start();
    expect(await mutateAndSettle(counter)).toBe('settled');

    const [outcome] = await Promise.all([mutateAndSettle(counter), counter.states.state.refresh()]);
    expect(outcome).toBe('settled');
    expect(counter.states.state.current()).toEqual({ count: 2 });
    await dispose();
  });

  it('settles a mutation that races a generation change', async () => {
    const { control, counter, dispose } = await start();
    expect(await mutateAndSettle(counter)).toBe('settled');
    control.beforeResult = () => control.restart(2);

    expect(await mutateAndSettle(counter)).toBe('settled');
    control.beforeResult = undefined;
    expect(await mutateAndSettle(counter)).toBe('settled');
    expect(counter.states.state.current()).toEqual({ count: 3 });
    await dispose();
  });

  it('settles on the restarted state when the update was lost before a restart', async () => {
    const { control, counter, dispose } = await start();
    control.dropNextUpdates();
    control.beforeResult = () => control.restart(2);

    expect(await mutateAndSettle(counter)).toBe('settled');
    expect(counter.states.state.current()).toEqual({ count: 1 });
    await dispose();
  });

  it('still times out with settled: false when an update is genuinely lost', async () => {
    const { clock, control, counter, dispose } = await start();
    control.dropNextUpdates();

    const invocation = counter.mutations.bump({});
    expect(await withoutTime(invocation)).toBe('pending');
    await clock.advanceBy(15_000);
    const resolved = await invocation;
    expect(resolved.result.success && resolved.result.data.settled).toBe(false);
    expect(counter.states.state.current()).toEqual({ count: 0 });
    await dispose();
  });
});

describe('settling mutations under random reseeds', () => {
  /** Small deterministic PRNG so a failing seed can be replayed. */
  function prng(seed: number) {
    let state = seed >>> 0 || 1;
    return () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) / 0x1_0000_0000;
    };
  }

  it('settles every mutation promptly, on a replica that already holds its effect', async () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const random = prng(seed);
      const clock = createManualClock();
      const { group, control } = controllableUpstream(1);
      const replica = createLiveModelReplicaCache(api.counter, group, { clock });
      const lease = replica.acquire({ id: `random-${seed}` });
      const counter = await lease.ready();
      let generation = 1;

      const mutateAndCheck = async () => {
        const invocation = await withoutTime(counter.mutations.bump({}));
        if (invocation === 'pending') throw new Error(`seed ${seed}: mutation result stalled`);
        if (!invocation.result.success) throw new Error(`seed ${seed}: mutation failed`);
        expect(invocation.result.data.settled, `seed ${seed}`).not.toBe(false);
        const settled = await withoutTime(invocation.settled);
        if (settled === 'pending') throw new Error(`seed ${seed}: settled stalled`);
        expect(counter.states.state.current().count, `seed ${seed}`).toBeGreaterThanOrEqual(
          invocation.result.data.data.count
        );
      };

      for (let step = 0; step < 12; step += 1) {
        const roll = random();
        if (roll < 0.35) await mutateAndCheck();
        else if (roll < 0.5) await Promise.all([mutateAndCheck(), mutateAndCheck()]);
        else if (roll < 0.65) await counter.states.state.refresh();
        else if (roll < 0.75) await Promise.all([mutateAndCheck(), counter.states.state.refresh()]);
        else if (roll < 0.9) {
          control.reconnect();
          await withoutTime(counter.states.state.refresh());
        } else {
          generation += 1;
          control.restart(generation);
          await withoutTime(counter.states.state.refresh());
        }
      }
      await mutateAndCheck();
      expect(counter.states.state.current(), `seed ${seed}`).toEqual(control.current());

      await lease.release();
      await replica.dispose();
    }
  });
});
