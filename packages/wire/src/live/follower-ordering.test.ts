import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { connect, defineContract, liveModel, liveState, memoryTransportPair, serve } from '../api';
import type { LiveSnapshot, LiveUpdate } from '../api/channel';
import { WireError } from '../api/protocol';
import { client as wireClient } from '../rpc/client';
import { createController } from '../rpc/controller';
import { resyncRetry } from './follower';
import type { LeasedLiveModelProvider } from './replica/leased-provider';
import { ReplicaState } from './replica/state';
import { LiveStateClient, LiveStateSource } from './state';

// Ordering of updates against a resync episode. Every case here asserts outcome and order only:
// no update dropped, none applied twice, order preserved, and no refresh left hanging. Timing is
// driven by explicit microtask turns or a manual clock, never by real-time bounds.

const stateSchema = z.object({ count: z.number(), log: z.array(z.number()) });
type State = z.infer<typeof stateSchema>;

/** Runs `turns` microtask turns. */
async function turns(count = 20): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

/** Lets the memory transport and every promise chain run to completion. */
async function settleTransport(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await turns();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Records the follower's cursor transitions so order and duplication can be checked. */
function recorder() {
  const applied: number[] = [];
  let cursor: number | undefined;
  const violations: string[] = [];
  return {
    applied,
    violations,
    onSeeded(sequence: number) {
      cursor = sequence;
    },
    onApplied(update: LiveUpdate) {
      if (cursor !== undefined && update.sequence !== cursor + 1)
        violations.push(`applied ${update.sequence} after ${cursor}`);
      cursor = update.sequence;
      applied.push(update.sequence);
    },
  };
}

/** A client following `source` directly, with refetches answered from the source on demand. */
function directFollower(
  options: {
    manualRefetch?: boolean;
    /** `request`: the answer carries the state as of the request, like a slow server. */
    snapshotAt?: 'answer' | 'request';
  } = {}
) {
  const source = new LiveStateSource<State>({ count: 0, log: [] }, 1);
  const pending: Array<() => void> = [];
  let refetches = 0;
  const record = recorder();
  const client: LiveStateClient<State> = new LiveStateClient<State>(
    stateSchema,
    () => {
      refetches += 1;
      if (!options.manualRefetch) return Promise.resolve(source.snapshot());
      // Answered later, with the source's state at answer (or request) time.
      const atRequest = source.snapshot();
      return new Promise<LiveSnapshot<State>>((resolve) =>
        pending.push(() =>
          resolve(options.snapshotAt === 'request' ? atRequest : source.snapshot())
        )
      );
    },
    () => {},
    {
      onResyncFailed: resyncRetry(),
      onSeeded: () => record.onSeeded(client.cursor?.sequence ?? -1),
      onApplied: (update) => record.onApplied(update),
    }
  );
  client.seed(source.snapshot());
  const unsubscribe = source.subscribe((update) => client.applyUpdate(update));
  const bump = () =>
    source.produce((draft) => {
      draft.count += 1;
      draft.log.push(draft.count);
    });
  return {
    source,
    client,
    record,
    bump,
    get refetches() {
      return refetches;
    },
    /** Answers the oldest pending refetch. */
    answer() {
      pending.shift()?.();
    },
    get pendingRefetches() {
      return pending.length;
    },
    dispose() {
      unsubscribe();
    },
  };
}

function expectCurrent(follower: ReturnType<typeof directFollower>): void {
  expect(follower.client.getSnapshot()).toEqual(follower.source.snapshot().data);
  expect(follower.client.cursor).toEqual(follower.source.cursor);
  expect(follower.client.stale).toBe(false);
  expect(follower.record.violations).toEqual([]);
}

describe('live follower: updates around the end of a resync', () => {
  it('applies a change made right after awaiting refresh() (direct source subscription)', async () => {
    const follower = directFollower();
    follower.bump();
    await follower.client.refresh();
    follower.bump();
    // Applied at once, without another resync or any further traffic.
    expect(follower.client.getSnapshot()).toEqual({ count: 2, log: [1, 2] });
    await turns();
    expectCurrent(follower);
    expect(follower.refetches).toBe(1);
  });

  it.each(Array.from({ length: 12 }, (_, depth) => depth))(
    'applies an update delivered %i microtask turns after the snapshot answer',
    async (depth) => {
      // Sweeps every point between the last replay and the end of the episode, as an update
      // arriving through a transport could land at any of them.
      const follower = directFollower({ manualRefetch: true });
      const updates: LiveUpdate[] = [];
      follower.dispose();
      const stop = follower.source.subscribe((update) => updates.push(update));
      const refreshed = follower.client.refresh();
      await turns(1);
      follower.answer();
      follower.bump();
      const update = updates.shift()!;
      void (async () => {
        await turns(depth);
        follower.client.applyUpdate(update);
      })();
      await refreshed;
      await turns();
      stop();

      expectCurrent(follower);
    }
  );

  it('applies a change made through a transport subscription right after refresh()', async () => {
    const contract = defineContract({
      item: liveModel({
        key: z.object({ id: z.string() }),
        states: { value: liveState({ data: stateSchema }) },
      }),
    });
    const source = new LiveStateSource<State>({ count: 0, log: [] }, 1);
    const provider: LeasedLiveModelProvider<typeof contract.item> = {
      kind: 'leasedLiveModelProvider',
      contract: contract.item,
      acquireState: () => ({ ready: async () => source, release: async () => {} }),
      runMutation: async () => {
        throw new Error('no mutations');
      },
      dispose: async () => {},
    };
    const pair = memoryTransportPair();
    const stop = serve(pair.right, createController(contract, { item: provider }));
    const connection = connect(pair.left);
    const replica = new ReplicaState<State>(
      wireClient(contract, connection).item.state({ id: 'a' }, 'value'),
      { schema: stateSchema }
    );
    try {
      await replica.ready;
      for (let round = 1; round <= 5; round += 1) {
        await replica.refresh();
        source.produce((draft) => {
          draft.count = round;
          draft.log.push(round);
        });
        await settleTransport();
        expect(replica.current()).toEqual(source.snapshot().data);
        expect(replica.stale).toBe(false);
      }
    } finally {
      replica.dispose();
      connection.dispose();
      stop();
    }
  });

  it('applies changes made while refresh() waiters are being resolved', async () => {
    const follower = directFollower({ manualRefetch: true });
    const seenByLaterWaiter: Array<State | undefined> = [];
    const first = follower.client.refresh().then(() => {
      // The first waiter to resume changes the source before the next one runs.
      follower.bump();
    });
    const second = follower.client.refresh().then(() => {
      seenByLaterWaiter.push(follower.client.getSnapshot());
      follower.bump();
    });
    await turns(1);
    follower.answer();
    await Promise.all([first, second]);
    await turns();

    expect(seenByLaterWaiter).toEqual([{ count: 1, log: [1] }]);
    expectCurrent(follower);
    expect(follower.client.getSnapshot()).toEqual({ count: 2, log: [1, 2] });
  });

  it('settles a refresh requested right after another one resolves', async () => {
    const follower = directFollower();
    let settled = 0;
    await follower.client.refresh();
    // Requested while the previous episode is ending.
    const again = follower.client.refresh().then(() => (settled += 1));
    follower.bump();
    const third = follower.client.refresh().then(() => (settled += 1));
    await turns();
    await Promise.all([again, third]);

    expect(settled).toBe(2);
    expectCurrent(follower);
  });

  it('settles back-to-back awaited refreshes', async () => {
    const follower = directFollower();
    for (let round = 0; round < 5; round += 1) {
      await follower.client.refresh();
      follower.bump();
    }
    let done = false;
    void follower.client.refresh().then(() => (done = true));
    await turns();
    expect(done).toBe(true);
    expectCurrent(follower);
  });

  it('resyncs again on a sequence gap found while a refresh is in flight, losing nothing', async () => {
    const follower = directFollower({ manualRefetch: true, snapshotAt: 'request' });
    follower.dispose();
    const queued: LiveUpdate[] = [];
    const stop = follower.source.subscribe((update) => queued.push(update));
    const refreshed = follower.client.refresh();
    await turns(1);
    // While the refetch is out, three updates are produced and one of them never reaches the
    // follower, as after a lost frame: 1 and 3 arrive, 2 does not.
    follower.bump();
    follower.bump();
    follower.bump();
    follower.client.applyUpdate(queued[0]!);
    follower.client.applyUpdate(queued[2]!);
    // The answer is the state as of the request (sequence 0): replaying 1 works, 3 leaves a gap.
    follower.answer();
    await turns();
    expect(follower.refetches).toBe(2);
    expect(follower.client.stale).toBe(true);
    // More arrives during the second refetch and is held for it.
    follower.bump();
    follower.client.applyUpdate(queued[3]!);
    follower.answer();
    await refreshed;
    await turns();
    stop();

    expectCurrent(follower);
    expect(follower.client.getSnapshot()).toEqual({ count: 4, log: [1, 2, 3, 4] });
  });

  it('applies nothing after teardown during the hold', async () => {
    const follower = directFollower({ manualRefetch: true });
    const refreshed = follower.client.refresh();
    const outcome = refreshed.then(
      () => 'resolved',
      () => 'rejected'
    );
    await turns(1);
    follower.bump();
    follower.bump();
    const before = follower.client.getSnapshot();
    const cursorBefore = follower.client.cursor;
    const appliedBefore = [...follower.record.applied];
    follower.client.dispose();
    follower.bump();
    follower.answer();
    await turns();

    expect(await outcome).toBe('rejected');
    expect(follower.client.getSnapshot()).toEqual(before);
    expect(follower.client.cursor).toEqual(cursorBefore);
    // Whatever was held is discarded with the follower; nothing is applied after teardown.
    expect(follower.record.applied).toEqual(appliedBefore);
    expect(follower.record.violations).toEqual([]);
  });

  it('keeps order across a resync that waits for a reconnect', async () => {
    const clock = createManualClock();
    const source = new LiveStateSource<State>({ count: 0, log: [] }, 1);
    let connected = false;
    const record = recorder();
    const client: LiveStateClient<State> = new LiveStateClient<State>(
      stateSchema,
      async () => {
        if (!connected) throw new WireError('DISCONNECTED', 'Wire transport disconnected');
        return source.snapshot();
      },
      () => {},
      {
        clock,
        onResyncFailed: resyncRetry(),
        onSeeded: () => record.onSeeded(client.cursor?.sequence ?? -1),
        onApplied: (update) => record.onApplied(update),
      }
    );
    client.seed(source.snapshot());
    const updates: LiveUpdate[] = [];
    source.subscribe((update) => updates.push(update));
    const refreshed = client.refresh();
    await clock.advanceBy(0);
    // Waiting for a reconnect: updates still arrive and must stay in order.
    for (let i = 1; i <= 3; i += 1)
      source.produce((draft) => {
        draft.count = i;
        draft.log.push(i);
      });
    for (const update of updates.splice(0)) client.applyUpdate(update);
    expect(client.stale).toBe(true);
    connected = true;
    client.invalidate();
    source.produce((draft) => {
      draft.count = 4;
      draft.log.push(4);
    });
    for (const update of updates.splice(0)) client.applyUpdate(update);
    await refreshed;
    await clock.advanceBy(0);

    expect(client.getSnapshot()).toEqual(source.snapshot().data);
    expect(client.cursor).toEqual(source.cursor);
    expect(client.stale).toBe(false);
    expect(record.violations).toEqual([]);
  });
});

describe('live follower: randomized interleavings', () => {
  // A deterministic generator, so every failure reproduces from its seed.
  function random(seed: number) {
    let state = seed >>> 0 || 1;
    return () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) / 0x1_0000_0000;
    };
  }

  it.each(Array.from({ length: 60 }, (_, seed) => seed + 1))(
    'converges with every update applied once, in order (seed %i)',
    async (seed) => {
      const next = random(seed);
      const follower = directFollower({
        manualRefetch: true,
        snapshotAt: seed % 2 === 0 ? 'request' : 'answer',
      });
      follower.dispose();
      // An ordered channel from the source, delivered in steps like a transport.
      const inFlight: LiveUpdate[] = [];
      const stop = follower.source.subscribe((update) => inFlight.push(update));
      const refreshes: Array<Promise<unknown>> = [];
      let unsettled = 0;
      for (let step = 0; step < 60; step += 1) {
        const roll = next();
        if (roll < 0.3) follower.bump();
        else if (roll < 0.55 && inFlight.length > 0) follower.client.applyUpdate(inFlight.shift()!);
        else if (roll < 0.65) {
          unsettled += 1;
          refreshes.push(follower.client.refresh().finally(() => (unsettled -= 1)));
        } else if (roll < 0.7) follower.client.invalidate();
        else if (roll < 0.85) follower.answer();
        else await turns(Math.floor(next() * 6));
      }
      // Quiesce: deliver everything, answer every refetch, until nothing is left.
      for (let round = 0; round < 50; round += 1) {
        while (inFlight.length > 0) follower.client.applyUpdate(inFlight.shift()!);
        while (follower.pendingRefetches > 0) follower.answer();
        await turns();
        if (inFlight.length === 0 && follower.pendingRefetches === 0 && !follower.client.stale)
          break;
      }
      await Promise.all(refreshes);
      stop();

      expect(unsettled).toBe(0);
      expectCurrent(follower);
    }
  );
});
