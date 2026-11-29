import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  connect,
  defineContract,
  encodeTopic,
  liveModel,
  liveState,
  memoryTransportPair,
  serve,
} from '../api';
import type { LiveSnapshot, LiveUpdate } from '../api/channel';
import { WireError } from '../api/protocol';
import { client as wireClient } from '../rpc/client';
import { createController } from '../rpc/controller';
import { resyncMarkStale, resyncRetry } from './follower';
import type { LeasedLiveModelProvider } from './replica/leased-provider';
import { ReplicaState } from './replica/state';
import { LiveStateClient, LiveStateSource } from './state';

// Liveness of the resync loop: a follower that is holding updates always has a running loop to
// replay them, every trigger that lands while a refetch is out is honoured, and once the
// transport is connected and traffic stops the follower converges and every refresh() settles.
// Timing is explicit microtask turns or a manual clock; there are no real-time bounds.

const stateSchema = z.object({ count: z.number(), log: z.array(z.number()) });
type State = z.infer<typeof stateSchema>;

const disconnected = () => new WireError('DISCONNECTED', 'Wire transport disconnected');

async function turns(count = 20): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

/** Lets the memory transport and promise chains run (no real-time wait). */
async function settleTransport(clock?: ManualClock): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await turns();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (clock) await clock.advanceBy(0);
  }
}

/** A follower with manually answered refetches over a connection that can drop. */
function harness(options: { policy?: 'retry' | 'stale'; snapshotAt?: 'request' | 'answer' } = {}) {
  const clock = createManualClock();
  const source = new LiveStateSource<State>({ count: 0, log: [] }, 1);
  const pending: Array<{ requestedAt: LiveSnapshot<State>; answer: () => void }> = [];
  let connected = true;
  /** A layer behind the topic (a worker link) fails snapshots while frames keep flowing. */
  let snapshotsDown = false;
  let refetches = 0;
  let violation: string | undefined;
  let cursor: number | undefined;
  const client: LiveStateClient<State> = new LiveStateClient<State>(
    stateSchema,
    () => {
      refetches += 1;
      const requestedAt = source.snapshot();
      return new Promise<LiveSnapshot<State>>((resolve, reject) => {
        pending.push({
          requestedAt,
          answer: () => {
            // A connection that dropped while the request was out fails it.
            if (!connected || snapshotsDown) reject(disconnected());
            else resolve(options.snapshotAt === 'request' ? requestedAt : source.snapshot());
          },
        });
      });
    },
    () => {},
    {
      clock,
      onResyncFailed: options.policy === 'stale' ? resyncMarkStale() : resyncRetry(),
      onSeeded: () => {
        cursor = client.cursor?.sequence;
      },
      onApplied: (update) => {
        if (cursor !== undefined && update.sequence !== cursor + 1)
          violation ??= `applied ${update.sequence} after ${cursor}`;
        cursor = update.sequence;
      },
    }
  );
  client.seed(source.snapshot());
  // The ordered stream from the source; delivery is explicit, like a transport.
  const stream: LiveUpdate[] = [];
  source.subscribe((update) => stream.push(update));
  return {
    clock,
    source,
    client,
    stream,
    get connected() {
      return connected;
    },
    get refetches() {
      return refetches;
    },
    get pending() {
      return pending.length;
    },
    get violation() {
      return violation;
    },
    bump() {
      source.produce((draft) => {
        draft.count += 1;
        draft.log.push(draft.count);
      });
    },
    deliver() {
      const update = stream.shift();
      if (update) client.applyUpdate(update);
    },
    answer() {
      pending.shift()?.answer();
    },
    /** Snapshots fail with DISCONNECTED without the topic detaching: no reattach will come. */
    setSnapshotsDown(down: boolean) {
      snapshotsDown = down;
    },
    /** The transport drops: what was in flight on it is lost. */
    disconnect() {
      connected = false;
      stream.length = 0;
    },
    /**
     * The transport is back; the connection re-attaches and the replica invalidates. Like the
     * real connection, this happens once per reconnection, never while already connected.
     */
    reconnect(reattach = true) {
      if (connected) return;
      connected = true;
      if (reattach) client.invalidate();
    },
  };
}

describe('live follower liveness around a failed refetch', () => {
  it('honours an invalidate that lands before the refetch fails with DISCONNECTED', async () => {
    const h = harness();
    // 1. A resync is open with its refetch in flight.
    let settled = false;
    const refreshed = h.client.refresh().then(() => (settled = true));
    await turns(1);
    expect(h.pending).toBe(1);
    // 2. The connection drops; on its return the reattach invalidates while the old refetch's
    //    rejection has not reached the loop yet.
    h.disconnect();
    h.client.invalidate();
    // 3. The old refetch, sent on the dropped connection, fails with DISCONNECTED.
    h.answer();
    h.reconnect(false);
    await turns();
    // 4. ...and the invalidate is honoured at once: a new refetch, without any clock time.
    expect(h.refetches).toBe(2);
    h.answer();
    await refreshed;
    expect(settled).toBe(true);
    // Later updates apply directly; nothing is trapped in a hold buffer.
    h.bump();
    h.deliver();
    expect(h.client.getSnapshot()).toEqual(h.source.snapshot().data);
    expect(h.client.stale).toBe(false);
    expect(h.violation).toBeUndefined();
  });

  it('keeps retrying while disconnected and settles once connected, without a reattach', async () => {
    // DISCONNECTED from a layer that never re-attaches the topic (for example a worker link
    // that was not ready): the retry wait is the waker.
    const h = harness();
    const refreshed = h.client.refresh();
    let settled = false;
    void refreshed.then(() => (settled = true));
    await turns(1);
    h.disconnect();
    h.answer();
    await turns();
    // Waiting out the policy's delay; updates arriving meanwhile are held in order.
    for (let step = 0; step < 6; step += 1) {
      await h.clock.advanceBy(5_000);
      h.answer();
      await turns();
    }
    expect(settled).toBe(false);
    h.reconnect(false);
    for (let step = 0; step < 3 && !settled; step += 1) {
      await h.clock.advanceBy(5_000);
      h.answer();
      await turns();
    }
    expect(settled).toBe(true);
    expect(h.client.stale).toBe(false);
    expect(h.client.getSnapshot()).toEqual(h.source.snapshot().data);
  });

  it('ends a retry wait at once when the transport re-attaches', async () => {
    const h = harness();
    const refreshed = h.client.refresh();
    await turns(1);
    h.disconnect();
    h.answer();
    await turns();
    // Several failures: the wait has grown to the policy's longest delay.
    for (let step = 0; step < 4; step += 1) {
      await h.clock.advanceBy(5_000);
      h.answer();
      await turns();
    }
    const before = h.refetches;
    h.reconnect();
    await turns();
    // No clock time passed: the reattach woke the loop.
    expect(h.refetches).toBe(before + 1);
    h.answer();
    await refreshed;
    expect(h.client.stale).toBe(false);
  });

  it('bounds updates held while waiting, and converges after an overflow', async () => {
    const h = harness();
    const refreshed = h.client.refresh();
    await turns(1);
    h.disconnect();
    h.answer();
    await turns();
    // A stream that is still delivering (from a layer that is up) while snapshots fail.
    h.reconnect(false);
    h.disconnect();
    const before = h.refetches;
    for (let i = 0; i < 1_001; i += 1) {
      h.bump();
      h.deliver();
    }
    // The 1,001st update overflowed the buffer: it was discarded and a refetch requested at
    // once, without waiting out the delay.
    await turns();
    expect(h.refetches).toBe(before + 1);
    h.reconnect(false);
    h.answer();
    await refreshed;
    expect(h.client.getSnapshot()).toEqual(h.source.snapshot().data);
    expect(h.client.stale).toBe(false);
    expect(h.violation).toBeUndefined();
  });

  it('drops to the stale state and rejects waiters when the policy gives up', async () => {
    const h = harness({ policy: 'stale' });
    const outcome = h.client.refresh().then(
      () => 'resolved',
      () => 'rejected'
    );
    await turns(1);
    h.bump();
    h.deliver(); // held
    h.disconnect();
    h.answer();
    expect(await outcome).toBe('rejected');
    expect(h.client.stale).toBe(true);
    // Not holding any more: the next trigger starts a fresh resync and converges.
    h.reconnect();
    await turns(1);
    h.answer();
    await turns();
    expect(h.client.getSnapshot()).toEqual(h.source.snapshot().data);
    expect(h.client.stale).toBe(false);
  });
});

describe('replica over Wire: re-attach racing a DISCONNECTED snapshot', () => {
  async function proxiedReplica(clock: ManualClock) {
    const contract = defineContract({
      item: liveModel({
        key: z.object({ id: z.string() }),
        states: { value: liveState({ data: stateSchema }) },
      }),
    });
    const topic = encodeTopic(contract.item.states.value.id, { id: 'a' });
    const source = new LiveStateSource<State>({ count: 0, log: [] }, 1);
    // A proxy in front of the source: the test decides when (and how) a snapshot answers.
    let failNextSnapshot = false;
    let failSnapshot: (() => void) | undefined;
    const proxied = {
      snapshot(): Promise<LiveSnapshot<State>> {
        if (!failNextSnapshot) return Promise.resolve(source.snapshot());
        failNextSnapshot = false;
        return new Promise((_resolve, reject) => {
          failSnapshot = () => reject(new WireError('DISCONNECTED', 'downstream disconnected'));
        });
      },
      subscribe: (cb: (update: LiveUpdate) => void) => source.subscribe(cb),
    };
    const provider: LeasedLiveModelProvider<typeof contract.item> = {
      kind: 'leasedLiveModelProvider',
      contract: contract.item,
      acquireState: () => ({ ready: async () => proxied, release: async () => {} }),
      runMutation: async () => {
        throw new Error('no mutations');
      },
      dispose: async () => {},
    };
    const pair = memoryTransportPair();
    let sendFrame: ((frame: never) => void) | undefined;
    const left = {
      ...pair.left,
      onMessage(cb: Parameters<typeof pair.left.onMessage>[0]) {
        sendFrame = cb as (frame: never) => void;
        return pair.left.onMessage(cb);
      },
    };
    const stop = serve(pair.right, createController(contract, { item: provider }));
    const connection = connect(left);
    const replica = new ReplicaState<State>(
      wireClient(contract, connection).item.state({ id: 'a' }, 'value'),
      { schema: stateSchema, clock }
    );
    await replica.ready;
    return {
      source,
      replica,
      armFailingSnapshot: () => (failNextSnapshot = true),
      get snapshotOut() {
        return failSnapshot !== undefined;
      },
      failSnapshot: () => failSnapshot?.(),
      /** What a proxy sends after its own downstream re-attached: onReattach -> invalidate. */
      topicGap: () => sendFrame?.({ kind: 'topic-gap', topic } as never),
      async dispose() {
        await replica.dispose();
        connection.dispose();
        stop();
      },
    };
  }

  it.each(['before', 'after'] as const)(
    'settles and stays current when the topic-gap lands %s the DISCONNECTED snapshot error',
    async (order) => {
      const clock = createManualClock();
      const r = await proxiedReplica(clock);
      try {
        r.armFailingSnapshot();
        let settled = false;
        const refreshed = r.replica.refresh().then(() => (settled = true));
        for (let i = 0; i < 10 && !r.snapshotOut; i += 1) await settleTransport();
        expect(r.snapshotOut).toBe(true);
        if (order === 'before') {
          r.topicGap();
          r.failSnapshot();
        } else {
          r.failSnapshot();
          await settleTransport();
          r.topicGap();
        }
        await settleTransport(clock);
        await refreshed;
        expect(settled).toBe(true);
        // Live updates after the re-attach apply; nothing is trapped.
        r.source.produce((draft) => {
          draft.count = 1;
          draft.log.push(1);
        });
        r.source.produce((draft) => {
          draft.count = 2;
          draft.log.push(2);
        });
        await settleTransport(clock);
        expect(r.replica.current()).toEqual({ count: 2, log: [1, 2] });
        expect(r.replica.stale).toBe(false);
      } finally {
        await r.dispose();
      }
    }
  );

  it('recovers on its retry wait when no topic-gap ever arrives', async () => {
    const clock = createManualClock();
    const r = await proxiedReplica(clock);
    try {
      r.armFailingSnapshot();
      let settled = false;
      void r.replica.refresh().then(() => (settled = true));
      for (let i = 0; i < 10 && !r.snapshotOut; i += 1) await settleTransport();
      r.failSnapshot();
      await settleTransport();
      expect(settled).toBe(false);
      // The policy's first delay passes; the retried snapshot succeeds.
      await clock.advanceBy(250);
      await settleTransport(clock);
      expect(settled).toBe(true);
      r.source.produce((draft) => {
        draft.count = 3;
        draft.log.push(3);
      });
      await settleTransport(clock);
      expect(r.replica.current()).toEqual({ count: 3, log: [3] });
      expect(r.replica.stale).toBe(false);
    } finally {
      await r.dispose();
    }
  });
});

describe('live follower: randomized disconnects, reattaches and triggers', () => {
  function random(seed: number) {
    let state = seed >>> 0 || 1;
    return () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) / 0x1_0000_0000;
    };
  }

  /**
   * One run: random produce, delivery, dropped frames, refresh(), invalidate(), disconnects and
   * reconnects (with and without a reattach), refetch answers, and triggers scheduled a random
   * number of microtask turns after an answer, so they land at every step around a refetch's
   * success or DISCONNECTED rejection. Then quiesce: connected, traffic stopped.
   * Returns a failure description, or undefined.
   */
  async function run(seed: number): Promise<string | undefined> {
    const next = random(seed);
    const h = harness({ snapshotAt: seed % 2 === 0 ? 'request' : 'answer' });
    const refreshes: Array<Promise<unknown>> = [];
    let unsettled = 0;
    let quiescing = false;
    const later = (turnCount: number, action: () => void) =>
      void (async () => {
        await turns(turnCount);
        // Scheduled triggers belong to the random phase; quiescing means traffic has stopped.
        if (!quiescing) action();
      })();
    const trigger = () => {
      const roll = next();
      if (roll < 0.4) h.client.invalidate();
      else if (roll < 0.7) {
        unsettled += 1;
        refreshes.push(
          h.client
            .refresh()
            .catch(() => {})
            .finally(() => (unsettled -= 1))
        );
      } else if (roll < 0.85) h.reconnect();
      else h.disconnect();
    };
    // A frame the server could not deliver: it reports a topic-gap a few turns later.
    const dropFrame = () => {
      h.stream.shift();
      // The gap report is part of the drop, so it is delivered even once traffic stops.
      const delay = Math.floor(next() * 8);
      void (async () => {
        await turns(delay);
        h.client.invalidate();
      })();
    };
    for (let step = 0; step < 50; step += 1) {
      const roll = next();
      if (roll < 0.2) h.bump();
      else if (roll < 0.35) h.deliver();
      else if (roll < 0.38) dropFrame();
      else if (roll < 0.5) trigger();
      else if (roll < 0.62) {
        h.answer();
        // Something lands a random number of turns after the answer.
        later(Math.floor(next() * 8), trigger);
      } else if (roll < 0.68) h.disconnect();
      else if (roll < 0.72) h.reconnect();
      else if (roll < 0.76) h.setSnapshotsDown(next() < 0.5);
      else if (roll < 0.84) await h.clock.advanceBy(Math.floor(next() * 3_000));
      else await turns(Math.floor(next() * 8));
      if (h.violation) return `seed ${seed}: ${h.violation}`;
    }
    // Quiesce: traffic stops, the transport is up and the connection re-attached.
    quiescing = true;
    await turns();
    h.setSnapshotsDown(false);
    // Only a real reconnection re-attaches: a follower that lost its reattach gets no second one.
    h.reconnect();
    for (let round = 0; round < 40; round += 1) {
      await turns();
      while (h.stream.length > 0) h.deliver();
      while (h.pending > 0) h.answer();
      await turns();
      await h.clock.advanceBy(5_000);
      if (h.stream.length === 0 && h.pending === 0 && !h.client.stale && unsettled === 0) break;
    }
    await turns();
    if (h.violation) return `seed ${seed}: ${h.violation}`;
    if (unsettled !== 0) return `seed ${seed}: ${unsettled} refresh() calls never settled`;
    if (h.client.stale) return `seed ${seed}: still stale after quiescing`;
    const expected = h.source.snapshot();
    if (JSON.stringify(h.client.getSnapshot()) !== JSON.stringify(expected.data))
      return `seed ${seed}: state differs from the source`;
    if (h.client.cursor?.sequence !== expected.sequence)
      return `seed ${seed}: cursor ${h.client.cursor?.sequence} != ${expected.sequence}`;
    await Promise.all(refreshes);
    return undefined;
  }

  it('converges and settles every refresh across 6,000 seeds', async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 6_000; seed += 1) {
      const failure = await run(seed);
      if (failure) failures.push(failure);
      if (failures.length >= 5) break;
    }
    expect(failures).toEqual([]);
  }, 600_000);
});
