import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LiveSnapshot, LiveUpdate } from '../api/channel';
import { WireError } from '../api/protocol';
import { resyncMarkStale, resyncRetry } from './follower';
import { LiveStateClient, LiveStateSource } from './state';

// #3444's randomized liveness run, extended with a peer that sends unappliable updates at
// random points: during normal operation, while a resync is open, and so into the held buffer
// that is replayed on the next snapshot. Invariants: every applied update is the next in order
// (exactly once, in order), the follower converges once the peer behaves again, every refresh()
// settles, and Object.prototype is never touched. A second run checks that a peer that keeps
// sending unappliable updates gets refetches at the failure policy's pace. Time is a manual
// clock; there are no real-time bounds.

const stateSchema = z.object({ count: z.number(), log: z.array(z.number()) });
type State = z.infer<typeof stateSchema>;

const disconnected = () => new WireError('DISCONNECTED', 'Wire transport disconnected');

async function turns(count = 20): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function prototypeTouched(): boolean {
  return Object.keys(Object.prototype).length > 0 || 'polluted' in {};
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
    /** The peer floods `count` frames at once (past the hold buffer's cap if large enough). */
    flood(count: number) {
      const generation = client.cursor?.generation ?? 1;
      for (let i = 0; i < count; i += 1) {
        client.applyUpdate({
          generation,
          baseSequence: 10_000 + i,
          sequence: 10_001 + i,
          timestamp: 0,
          delta: [{ op: 'replace', path: ['missing', 'x'], value: i }],
        });
      }
    },
    /**
     * The peer sends this frame with a patch that cannot be applied (it reaches through a key
     * the state does not own, or through `__proto__`), in place of the real one.
     */
    deliverUnappliable(proto: boolean) {
      const update = stream.shift();
      if (!update) return;
      client.applyUpdate({
        ...update,
        delta: proto
          ? [{ op: 'add', path: ['__proto__', 'polluted'], value: 'yes' }]
          : [{ op: 'replace', path: ['missing', 'x'], value: 1 }],
      });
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

describe('live follower: randomized unappliable updates, disconnects and triggers', () => {
  /**
   * One run: random produce, delivery, dropped frames, refresh(), invalidate(), disconnects and
   * reconnects (with and without a reattach), refetch answers, and triggers scheduled a random
   * number of microtask turns after an answer, so they land at every step around a refetch's
   * success or DISCONNECTED rejection. Then quiesce: connected, traffic stopped.
   * Returns a failure description, or undefined.
   */
  async function run(
    seed: number,
    focus: 'mixed' | 'replay' = 'mixed'
  ): Promise<string | undefined> {
    const next = random(seed);
    // `replay`: snapshots carry the state as of the request, so held frames are replayed on them
    // rather than folded in, and the peer misbehaves mostly while a refetch is out.
    const h = harness({ snapshotAt: focus === 'replay' || seed % 2 === 0 ? 'request' : 'answer' });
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
    // A third of the runs keep the peer misbehaving for most of the random phase.
    const badness = focus === 'replay' ? 0.3 : seed % 3 === 0 ? 0.6 : 0.15;
    for (let step = 0; step < 50; step += 1) {
      const roll = next();
      if (roll < 0.2) h.bump();
      else if (roll < 0.35) {
        // While a refetch is out the frame is held and replayed on the next snapshot.
        if (next() < (h.pending > 0 ? Math.min(1, badness * 3) : badness))
          h.deliverUnappliable(next() < 0.5);
        else h.deliver();
      } else if (roll < 0.38) dropFrame();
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
      if (prototypeTouched()) return `seed ${seed}: Object.prototype touched`;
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
    if (prototypeTouched()) return `seed ${seed}: Object.prototype touched`;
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

  it('converges with unappliable frames replayed from the hold, across 3,000 seeds', async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 3_000; seed += 1) {
      const failure = await run(seed, 'replay');
      if (failure) failures.push(failure);
      if (failures.length >= 5) break;
    }
    expect(failures).toEqual([]);
  }, 600_000);

  it('converges and settles every refresh across 6,000 seeds with a misbehaving peer', async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 6_000; seed += 1) {
      const failure = await run(seed);
      if (failure) failures.push(failure);
      if (failures.length >= 5) break;
    }
    expect(failures).toEqual([]);
  }, 600_000);
});

describe('live follower: a peer that keeps sending unappliable updates', () => {
  /**
   * The peer answers every snapshot and every quiet moment with an unappliable update, for one
   * simulated minute, with random delays and timing; no other trigger. Returns the refetch
   * count and the simulated time.
   */
  async function run(seed: number, answerWith: 'immediately' | 'randomly') {
    const next = random(seed);
    const h = harness();
    let elapsed = 0;
    let floods = 0;
    while (elapsed < 60_000) {
      h.bump();
      h.deliverUnappliable(next() < 0.5);
      // Waiting out a refusal backoff (stale, no refetch out): the peer tries to cut it short,
      // by flooding past the hold cap or by sending a topic-gap frame (an invalidate).
      if (h.client.stale && h.pending === 0) {
        const roll = next();
        if (roll < 0.25) {
          h.flood(1_001 + Math.floor(next() * 2_000));
          floods += 1;
        } else if (roll < 0.4) h.client.invalidate();
      }
      if (answerWith === 'immediately' || next() < 0.5) {
        while (h.pending > 0) h.answer();
      }
      await turns(Math.floor(next() * 6));
      const step = Math.floor(next() * 400);
      await h.clock.advanceBy(step);
      elapsed += step;
    }
    return { refetches: h.refetches, elapsed, h, floods };
  }

  it('gets refetches at the policy pace, not the peer pace (2,000 seeds)', async () => {
    // Default policy: waits of 0.25, 1, 2.5, then 5 s. One immediate refetch, the ramp, then at
    // most one per 5 s, plus slack for a refetch already out when the minute ends.
    const bound = 1 + 3 + Math.ceil(60_000 / 5_000) + 2;
    const worst: number[] = [];
    let floods = 0;
    for (let seed = 1; seed <= 2_000; seed += 1) {
      const result = await run(seed, seed % 2 === 0 ? 'immediately' : 'randomly');
      const { refetches, h } = result;
      floods += result.floods;
      worst.push(refetches);
      expect(refetches, `seed ${seed}`).toBeLessThanOrEqual(bound);
      expect(prototypeTouched(), `seed ${seed}`).toBe(false);
      expect(h.violation, `seed ${seed}`).toBeUndefined();
    }
    expect(Math.max(...worst)).toBeLessThanOrEqual(bound);
    // The flood path was exercised.
    expect(floods).toBeGreaterThan(100);
  }, 600_000);

  it('stays stale but recovers on the next trigger once the policy gives up', async () => {
    const h = harness({ policy: 'stale' });
    h.bump();
    h.deliverUnappliable(false);
    await turns();
    h.answer();
    h.bump();
    h.deliverUnappliable(true);
    await turns();
    // Gave up: stale, nothing held, no refetch out.
    expect(h.client.stale).toBe(true);
    const before = h.refetches;
    await h.clock.advanceBy(60_000);
    expect(h.refetches).toBe(before);
    const refreshed = h.client.refresh();
    await turns();
    h.answer();
    await refreshed;
    expect(h.client.stale).toBe(false);
    expect(h.client.getSnapshot()).toEqual(h.source.snapshot().data);
  });
});
