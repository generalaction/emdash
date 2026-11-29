import { retrySchedule } from '@emdash/shared/scheduling';
import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { LiveSnapshot, LiveUpdate } from '../api/channel';
import type { WireResyncFailedEvent } from '../api/instrumentation';
import { WireError } from '../api/protocol';
import { resyncMarkStale, resyncRetry, type LiveResyncFailurePolicy } from './follower';
import { LiveJobClient } from './job';
import { liveJobStateSchema } from './protocol';
import { LiveStateClient } from './state';

const stateSchema = z.object({ count: z.number() });
type State = z.infer<typeof stateSchema>;

function snapshotOf(count: number, generation: number, sequence: number): LiveSnapshot<State> {
  return { generation, sequence, timestamp: 0, data: { count } };
}

function updateOf(
  generation: number,
  baseSequence: number,
  count: number,
  mutationIds: string[] = []
): LiveUpdate {
  return {
    generation,
    baseSequence,
    sequence: baseSequence + 1,
    timestamp: 0,
    delta: [{ op: 'replace', path: ['count'], value: count }],
    mutationIds,
  };
}

describe('follower resync failure policy', () => {
  it('retries a failed resync on the schedule until it succeeds', async () => {
    const clock = createManualClock();
    const failures: WireResyncFailedEvent[] = [];
    let refetches = 0;
    const client = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        if (refetches < 3) throw new Error(`refetch failure ${refetches}`);
        return snapshotOf(7, 2, 0);
      },
      () => {},
      {
        clock,
        onResyncFailed: resyncRetry({
          schedule: retrySchedule({ delaysMs: [100, 200], repeatLast: true }),
        }),
        instrumentation: { resyncFailed: (event) => failures.push(event) },
      }
    );
    client.seed(snapshotOf(0, 1, 0));

    // A generation bump forces a resync; the first two refetches fail.
    client.applyUpdate(updateOf(2, 0, 1));
    await clock.advanceBy(0);
    expect(refetches).toBe(1);
    expect(client.stale).toBe(true);

    await clock.advanceBy(100);
    expect(refetches).toBe(2);
    expect(client.stale).toBe(true);

    await clock.advanceBy(200);
    expect(refetches).toBe(3);
    expect(client.stale).toBe(false);
    expect(client.getSnapshot()).toEqual({ count: 7 });
    expect(failures).toMatchObject([
      { attempt: 1, willRetry: true },
      { attempt: 2, willRetry: true },
    ]);
  });

  it('marks the follower stale on give-up and recovers on the next update', async () => {
    const clock = createManualClock();
    const failures: WireResyncFailedEvent[] = [];
    let failRefetch = true;
    let refetches = 0;
    const client = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        if (failRefetch) throw new Error('refetch failure');
        return snapshotOf(9, 3, 0);
      },
      () => {},
      {
        clock,
        onResyncFailed: resyncMarkStale(),
        instrumentation: { resyncFailed: (event) => failures.push(event) },
      }
    );
    client.seed(snapshotOf(0, 1, 0));

    client.applyUpdate(updateOf(2, 0, 1));
    await clock.advanceBy(0);
    expect(refetches).toBe(1);
    expect(client.stale).toBe(true);
    expect(client.getSnapshot()).toEqual({ count: 0 });
    expect(failures).toMatchObject([{ attempt: 1, willRetry: false }]);

    // The next update re-triggers a fresh resync episode, which now succeeds.
    failRefetch = false;
    client.applyUpdate(updateOf(3, 5, 1));
    await clock.advanceBy(0);
    expect(refetches).toBe(2);
    expect(client.stale).toBe(false);
    expect(client.getSnapshot()).toEqual({ count: 9 });
  });

  it('rejects refresh() when the policy gives up', async () => {
    const clock = createManualClock();
    const client = new LiveStateClient<State>(
      stateSchema,
      async () => {
        throw new Error('permanently unreachable');
      },
      () => {},
      { clock, onResyncFailed: resyncMarkStale() }
    );
    client.seed(snapshotOf(0, 1, 0));

    await expect(client.refresh()).rejects.toThrow('permanently unreachable');
    expect(client.stale).toBe(true);
  });

  it('coalesces concurrent refresh() calls onto one resync', async () => {
    const clock = createManualClock();
    let refetches = 0;
    let release: (snapshot: LiveSnapshot<State>) => void = () => {};
    const client = new LiveStateClient<State>(
      stateSchema,
      () => {
        refetches += 1;
        return new Promise<LiveSnapshot<State>>((resolve) => {
          release = resolve;
        });
      },
      () => {},
      { clock, onResyncFailed: resyncRetry() }
    );
    client.seed(snapshotOf(0, 1, 0));

    const first = client.refresh();
    const second = client.refresh();
    await clock.advanceBy(0);
    release(snapshotOf(5, 2, 0));
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(refetches).toBe(1);
    expect(client.getSnapshot()).toEqual({ count: 5 });
  });

  it('re-runs the resync loop when a trigger arrives mid-reseed', async () => {
    const clock = createManualClock();
    const snapshots: Array<LiveSnapshot<State>> = [snapshotOf(1, 2, 0), snapshotOf(2, 3, 0)];
    const releases: Array<(snapshot: LiveSnapshot<State>) => void> = [];
    const client = new LiveStateClient<State>(
      stateSchema,
      () =>
        new Promise<LiveSnapshot<State>>((resolve) => {
          releases.push(resolve);
        }),
      () => {},
      { clock, onResyncFailed: resyncRetry() }
    );
    client.seed(snapshotOf(0, 1, 0));

    const refresh = client.refresh();
    let resolved = false;
    void refresh.then(() => {
      resolved = true;
    });
    await clock.advanceBy(0);
    expect(releases).toHaveLength(1);

    // A generation bump lands while the first reseed is still in flight.
    client.applyUpdate(updateOf(3, 0, 1));
    releases[0](snapshots[0]);
    await clock.advanceBy(0);

    // refresh() must not resolve on the now-stale seed; the loop re-runs.
    expect(resolved).toBe(false);
    expect(releases).toHaveLength(2);
    releases[1](snapshots[1]);
    await expect(refresh).resolves.toBeUndefined();
    expect(client.getSnapshot()).toEqual({ count: 2 });
    expect(client.stale).toBe(false);
  });

  it('converges in one reseed when same-generation updates keep arriving mid-reseed', async () => {
    // A busy host (many agent sessions) streams updates continuously. Updates that land while
    // the snapshot refetch is in flight must not force another refetch: the ones the snapshot
    // already covers are dropped and the newer ones are applied on top. Otherwise every refetch
    // window catches an update, the loop never settles, and refresh() never resolves.
    const clock = createManualClock();
    let refetches = 0;
    let release: (snapshot: LiveSnapshot<State>) => void = () => {};
    const client = new LiveStateClient<State>(
      stateSchema,
      () => {
        refetches += 1;
        return new Promise<LiveSnapshot<State>>((resolve) => {
          release = resolve;
        });
      },
      () => {},
      { clock, onResyncFailed: resyncRetry() }
    );
    client.seed(snapshotOf(0, 1, 0));

    // Reconnect after missed updates: a sequence gap starts the resync.
    client.applyUpdate(updateOf(1, 5, 6));
    await clock.advanceBy(0);
    expect(refetches).toBe(1);

    // While the refetch is in flight: one update the snapshot will include (9 -> 10)
    // and one that is newer than it (10 -> 11).
    client.applyUpdate(updateOf(1, 9, 10));
    client.applyUpdate(updateOf(1, 10, 11));
    release(snapshotOf(10, 1, 10));
    await clock.advanceBy(0);

    expect(refetches).toBe(1);
    expect(client.stale).toBe(false);
    expect(client.getSnapshot()).toEqual({ count: 11 });
    expect(client.cursor).toEqual({ generation: 1, sequence: 11 });
  });

  it('reseeds again when an update held mid-reseed leaves a gap past the snapshot', async () => {
    const clock = createManualClock();
    const releases: Array<(snapshot: LiveSnapshot<State>) => void> = [];
    const client = new LiveStateClient<State>(
      stateSchema,
      () =>
        new Promise<LiveSnapshot<State>>((resolve) => {
          releases.push(resolve);
        }),
      () => {},
      { clock, onResyncFailed: resyncRetry() }
    );
    client.seed(snapshotOf(0, 1, 0));

    client.applyUpdate(updateOf(1, 5, 6));
    await clock.advanceBy(0);
    // Held update 12 -> 13 cannot follow a snapshot at sequence 10: 10..12 are missing.
    client.applyUpdate(updateOf(1, 12, 13));
    releases[0](snapshotOf(10, 1, 10));
    await clock.advanceBy(0);

    expect(releases).toHaveLength(2);
    expect(client.stale).toBe(true);
    releases[1](snapshotOf(13, 1, 13));
    await clock.advanceBy(0);
    expect(client.stale).toBe(false);
    expect(client.getSnapshot()).toEqual({ count: 13 });
  });

  it('drains an update applied re-entrantly from onApplied before refresh resolves', async () => {
    const clock = createManualClock();
    let release: (snapshot: LiveSnapshot<State>) => void = () => {};
    let refetches = 0;
    let reentered = false;
    const client: LiveStateClient<State> = new LiveStateClient<State>(
      stateSchema,
      () => {
        refetches += 1;
        return new Promise<LiveSnapshot<State>>((resolve) => {
          release = resolve;
        });
      },
      () => {},
      {
        clock,
        onResyncFailed: resyncRetry(),
        onApplied: (update) => {
          // A callback that synchronously feeds the next update while the held queue drains.
          if (update.sequence === 11 && !reentered) {
            reentered = true;
            client.applyUpdate(updateOf(1, 11, 12));
          }
        },
      }
    );
    client.seed(snapshotOf(0, 1, 0));
    const refreshed = client.refresh();
    await clock.advanceBy(0);
    client.applyUpdate(updateOf(1, 10, 11));
    release(snapshotOf(10, 1, 10));
    await refreshed;
    await clock.advanceBy(0);

    expect(reentered).toBe(true);
    expect(refetches).toBe(1);
    expect(client.cursor).toEqual({ generation: 1, sequence: 12 });
    expect(client.getSnapshot()).toEqual({ count: 12 });
    expect(client.stale).toBe(false);
  });

  it.each([
    { held: 1_000, refetches: 1 },
    { held: 1_001, refetches: 2 },
  ])(
    'holds up to 1,000 updates mid-reseed and refetches once more past that ($held held)',
    async ({ held, refetches: expectedRefetches }) => {
      const clock = createManualClock();
      const releases: Array<(snapshot: LiveSnapshot<State>) => void> = [];
      const client = new LiveStateClient<State>(
        stateSchema,
        () =>
          new Promise<LiveSnapshot<State>>((resolve) => {
            releases.push(resolve);
          }),
        () => {},
        { clock, onResyncFailed: resyncRetry() }
      );
      client.seed(snapshotOf(0, 1, 0));
      const refreshed = client.refresh();
      await clock.advanceBy(0);
      for (let sequence = 10; sequence < 10 + held; sequence += 1) {
        client.applyUpdate(updateOf(1, sequence, sequence + 1));
      }
      const last = 10 + held;
      releases[0](snapshotOf(10, 1, 10));
      await clock.advanceBy(0);
      if (expectedRefetches > 1) {
        // The overflowing update was dropped with the queue; only a newer snapshot recovers.
        expect(client.stale).toBe(true);
        releases[1](snapshotOf(last, 1, last));
      }
      await refreshed;
      await clock.advanceBy(0);

      expect(releases).toHaveLength(expectedRefetches);
      expect(client.cursor).toEqual({ generation: 1, sequence: last });
      expect(client.getSnapshot()).toEqual({ count: last });
      expect(client.stale).toBe(false);
    }
  );

  it('retries quietly on its schedule while disconnected, and at once on reattach', async () => {
    const clock = createManualClock();
    const logger = { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() };
    let refetches = 0;
    let connected = false;
    const client = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        if (!connected) throw new WireError('DISCONNECTED', 'Wire transport disconnected');
        return snapshotOf(5, 1, 3);
      },
      () => {},
      {
        clock,
        logger: logger as never,
        onResyncFailed: resyncRetry({
          schedule: retrySchedule({ delaysMs: [1_000, 30_000], repeatLast: true }),
        }),
      }
    );
    client.seed(snapshotOf(0, 1, 0));
    const refreshed = client.refresh();
    let settled = false;
    void refreshed.then(() => {
      settled = true;
    });
    // The retry wait is the loop's own waker; nothing is parked.
    for (let step = 0; step < 3; step += 1) await clock.advanceBy(1_000);
    expect(refetches).toBe(2);
    expect(client.stale).toBe(true);
    expect(settled).toBe(false);
    // An expected disconnect is logged once at debug, never as a failure.
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledTimes(1);

    // Now waiting out 30 s: the replica's onReattach hook ends the wait at once.
    connected = true;
    client.invalidate();
    await refreshed;
    expect(refetches).toBe(3);
    expect(client.getSnapshot()).toEqual({ count: 5 });
  });

  it('keeps retrying on its schedule for failures other than a disconnect', async () => {
    const clock = createManualClock();
    let refetches = 0;
    const client = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        throw new WireError('TIMEOUT', 'Wire snapshot timed out');
      },
      () => {},
      {
        clock,
        onResyncFailed: resyncRetry({
          schedule: retrySchedule({ delaysMs: [100], repeatLast: true }),
        }),
      }
    );
    client.seed(snapshotOf(0, 1, 0));
    client.invalidate();
    for (let step = 0; step < 3; step += 1) await clock.advanceBy(100);
    expect(refetches).toBeGreaterThanOrEqual(3);
    client.dispose();
  });

  it('rejects pending refresh and waiters on dispose, including wait-forever waiters', async () => {
    const clock = createManualClock();
    const client = new LiveStateClient<State>(
      stateSchema,
      () => new Promise<LiveSnapshot<State>>(() => {}),
      () => {},
      { clock, onResyncFailed: resyncRetry() }
    );
    client.seed(snapshotOf(0, 1, 0));

    const refresh = client.refresh();
    const cursorWait = client.waitForCursor({ generation: 1, sequence: 10 }, 0);
    const mutationWait = client.waitForMutation('m1', 0);

    client.dispose();

    await expect(refresh).rejects.toThrow('disposed');
    await expect(cursorWait).rejects.toThrow('disposed');
    await expect(mutationWait).rejects.toThrow('disposed');
    await expect(client.refresh()).rejects.toThrow('disposed');
    await expect(client.waitForCursor({ generation: 1, sequence: 10 })).rejects.toThrow('disposed');
  });

  it('stops a retry loop on dispose', async () => {
    const clock = createManualClock();
    let refetches = 0;
    const client = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        throw new Error('refetch failure');
      },
      () => {},
      {
        clock,
        onResyncFailed: resyncRetry({
          schedule: retrySchedule({ delaysMs: [50], repeatLast: true }),
        }),
      }
    );
    client.seed(snapshotOf(0, 1, 0));

    client.invalidate();
    await clock.advanceBy(0);
    expect(refetches).toBe(1);

    client.dispose();
    await clock.advanceBy(1_000);
    expect(refetches).toBe(1);
  });

  it('rejects pending job waiters on dispose', async () => {
    const clock = createManualClock();
    const progressSchema = z.object({ step: z.number() });
    const resultSchema = z.object({ ok: z.boolean() });
    const errorSchema = z.object({ message: z.string() });
    const jobSchema = liveJobStateSchema(progressSchema, resultSchema, errorSchema);
    const client = new LiveJobClient(jobSchema, {
      refetchSnapshot: async () => {
        throw new Error('unused');
      },
      onResyncFailed: resyncMarkStale(),
      clock,
    });
    client.seed({
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: { status: 'running', startedAt: 0, progress: [], progressCount: 0 },
    });

    const terminal = client.waitForTerminal(0);
    const progress = client.waitForProgressCount(3, 0);

    client.dispose();

    await expect(terminal).rejects.toThrow('disposed');
    await expect(progress).rejects.toThrow('disposed');
    await expect(client.waitForTerminal()).rejects.toThrow('disposed');
  });

  it('never leaks an unhandled rejection from internal resync triggers', async () => {
    const clock = createManualClock();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const client = new LiveStateClient<State>(
        stateSchema,
        async () => {
          throw new Error('refetch failure');
        },
        () => {},
        { clock, onResyncFailed: resyncMarkStale() }
      );
      client.seed(snapshotOf(0, 1, 0));

      client.applyUpdate(updateOf(9, 0, 1));
      await clock.advanceBy(0);
      client.dispose();
      await clock.advanceBy(1_000);
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('follower facing a peer that keeps sending updates that cannot be applied', () => {
  // Valid shape, but the path reaches through a key the state does not own.
  function refusedUpdate(generation: number, baseSequence: number): LiveUpdate {
    return {
      generation,
      baseSequence,
      sequence: baseSequence + 1,
      timestamp: 0,
      delta: [{ op: 'add', path: ['__proto__', 'polluted'], value: 'yes' }],
    };
  }

  it('waits on the resync policy schedule instead of refetching at the peer pace', async () => {
    const clock = createManualClock();
    const failures: WireResyncFailedEvent[] = [];
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const logger = {
      level: 'debug' as const,
      debug: () => {},
      info: () => {},
      warn: (message: string, fields?: Record<string, unknown>) =>
        warnings.push({ message, fields }),
      error: () => {},
      child: () => logger,
    };
    let refetches = 0;
    // The hostile peer: after every snapshot it immediately sends another unusable update.
    const peerSends = () => queueMicrotask(() => client.applyUpdate(refusedUpdate(1, 0)));
    const client: LiveStateClient<State> = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        peerSends();
        return snapshotOf(refetches, 1, 0);
      },
      () => {},
      {
        clock,
        logger,
        onResyncFailed: resyncRetry({
          schedule: retrySchedule({ delaysMs: [100, 200, 400], repeatLast: true }),
        }),
        instrumentation: { resyncFailed: (event) => failures.push(event) },
      }
    );
    client.seed(snapshotOf(0, 1, 0));

    client.applyUpdate(refusedUpdate(1, 0));
    await clock.advanceBy(0);
    // The first refusal resyncs at once, like any other patch failure.
    expect(refetches).toBe(1);

    // Every further refusal in a row waits for the next delay of the schedule.
    await clock.advanceBy(99);
    expect(refetches).toBe(1);
    await clock.advanceBy(1);
    expect(refetches).toBe(2);
    await clock.advanceBy(199);
    expect(refetches).toBe(2);
    await clock.advanceBy(1);
    expect(refetches).toBe(3);
    await clock.advanceBy(400);
    expect(refetches).toBe(4);

    // The peer answered the fourth snapshot too, so the fourth wait has begun.
    expect(failures.map((event) => [event.attempt, event.willRetry])).toEqual([
      [1, true],
      [2, true],
      [3, true],
      [4, true],
    ]);
    expect(warnings.map((entry) => entry.message)).toContain(
      'wire live model peer keeps sending updates that cannot be applied'
    );
    expect(warnings.some((entry) => entry.fields?.['reason'] === 'patch-failed')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    client.dispose();
  });

  it('stops refetching when the policy gives up and stays stale', async () => {
    const clock = createManualClock();
    let refetches = 0;
    const client: LiveStateClient<State> = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        queueMicrotask(() => client.applyUpdate(refusedUpdate(1, 0)));
        return snapshotOf(refetches, 1, 0);
      },
      () => {},
      { clock, onResyncFailed: resyncMarkStale() }
    );
    client.seed(snapshotOf(0, 1, 0));

    client.applyUpdate(refusedUpdate(1, 0));
    await clock.runAll();
    expect(refetches).toBe(1);
    expect(client.stale).toBe(true);
    client.dispose();
  });

  it('resets the streak once an update applies', async () => {
    const clock = createManualClock();
    let refetches = 0;
    const client = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        return snapshotOf(0, 1, 0);
      },
      () => {},
      { clock, onResyncFailed: resyncRetry() }
    );
    client.seed(snapshotOf(0, 1, 0));
    for (let round = 1; round <= 3; round += 1) {
      // Refused, then an ordinary update applies: each refusal is a first refusal again and
      // resyncs at once, with no backoff.
      client.applyUpdate(refusedUpdate(1, 0));
      await clock.advanceBy(0);
      expect(refetches).toBe(round);
      client.applyUpdate(updateOf(1, 0, round));
      expect(client.getSnapshot()).toEqual({ count: round });
      client.seed(snapshotOf(0, 1, 0));
    }
    client.dispose();
  });
});

describe('refusal backoff after recovery', () => {
  function refusedUpdate(generation: number, baseSequence: number): LiveUpdate {
    return {
      generation,
      baseSequence,
      sequence: baseSequence + 1,
      timestamp: 0,
      delta: [{ op: 'add', path: ['__proto__', 'polluted'], value: 'yes' }],
    };
  }

  /**
   * Refusal 1 refetches at once; refusal 2 waits on the schedule; refusal 3 arrives during that
   * wait and is held. The wait ends, the refetch seeds, the held refusal 3 is replayed and refused
   * (a failed attempt, held updates of its generation dropped), the next wait ends and the
   * refetch after it recovers. Returns the client in that recovered state.
   */
  async function recoveredAfterRefusalDuringBackoff(onResyncFailed: LiveResyncFailurePolicy) {
    const clock = createManualClock();
    let refetches = 0;
    const failures: WireResyncFailedEvent[] = [];
    const client = new LiveStateClient<State>(
      stateSchema,
      async () => {
        refetches += 1;
        return snapshotOf(refetches, 1, 0);
      },
      () => {},
      { clock, onResyncFailed, instrumentation: { resyncFailed: (event) => failures.push(event) } }
    );
    client.seed(snapshotOf(0, 1, 0));
    client.applyUpdate(refusedUpdate(1, 0));
    await clock.advanceBy(0);
    expect(refetches).toBe(1);
    client.applyUpdate(refusedUpdate(1, 0));
    await clock.advanceBy(50);
    client.applyUpdate(refusedUpdate(1, 0));
    await clock.advanceBy(50);
    // Refetch 2 seeded, then the held refusal was replayed and refused: not fresh, waiting.
    expect(refetches).toBe(2);
    expect(client.stale).toBe(true);
    await clock.runAll();
    expect(refetches).toBe(3);
    expect(client.stale).toBe(false);
    return { clock, client, failures, refetches: () => refetches };
  }

  const schedule = () =>
    resyncRetry({ schedule: retrySchedule({ delaysMs: [100, 5_000], repeatLast: true }) });

  it('does not delay the next ordinary resync once a quiet model has recovered', async () => {
    const { clock, client, failures, refetches } =
      await recoveredAfterRefusalDuringBackoff(schedule());
    const failuresBefore = failures.length;
    client.applyUpdate(updateOf(2, 0, 9));
    await clock.advanceBy(0);
    expect(refetches()).toBe(4);
    expect(failures).toHaveLength(failuresBefore);
    client.dispose();
  });

  it('does not delay or fail refresh() after an update has applied', async () => {
    const { clock, client, failures, refetches } =
      await recoveredAfterRefusalDuringBackoff(schedule());
    const failuresBefore = failures.length;
    client.applyUpdate(updateOf(1, 0, 5));
    expect(client.getSnapshot()).toEqual({ count: 5 });
    const refreshed = client.refresh();
    await clock.advanceBy(0);
    await expect(refreshed).resolves.toBeUndefined();
    expect(refetches()).toBe(4);
    expect(failures).toHaveLength(failuresBefore);
    client.dispose();
  });

  it('still refetches on refresh() under a policy that gives up at once', async () => {
    const { clock, client, refetches } = await recoveredAfterRefusalDuringBackoff(
      // Retries attempts 1 and 2 (the two refusal waits above) and gives up on any other number,
      // so a stale backoff (old code: attempt -1) would reject refresh() without refetching.
      ({ attempt }) =>
        attempt === 1 || attempt === 2 ? { kind: 'retry', delayMs: 100 } : { kind: 'give-up' }
    );
    client.applyUpdate(updateOf(1, 0, 5));
    const refreshed = client.refresh();
    await clock.advanceBy(0);
    await expect(refreshed).resolves.toBeUndefined();
    expect(refetches()).toBe(4);
    client.dispose();
  });
});

describe('refusals inside a resync episode', () => {
  function bad(generation: number, baseSequence: number): LiveUpdate {
    return {
      generation,
      baseSequence,
      sequence: baseSequence + 1,
      timestamp: 0,
      delta: [{ op: 'add', path: ['missing', 'x'], value: 1 }],
    };
  }

  /** A follower whose refetches are answered by the test, with the snapshot it chooses. */
  function manual(onResyncFailed: LiveResyncFailurePolicy) {
    const clock = createManualClock();
    const pending: Array<(snapshot: LiveSnapshot<State>) => void> = [];
    const applied: number[] = [];
    const failures: WireResyncFailedEvent[] = [];
    let refetches = 0;
    const client: LiveStateClient<State> = new LiveStateClient<State>(
      stateSchema,
      () => {
        refetches += 1;
        return new Promise<LiveSnapshot<State>>((resolve) => pending.push(resolve));
      },
      () => {},
      {
        clock,
        onResyncFailed,
        onApplied: (update) => applied.push(update.sequence),
        instrumentation: { resyncFailed: (event) => failures.push(event) },
      }
    );
    client.seed(snapshotOf(0, 1, 0));
    return {
      clock,
      client,
      applied,
      failures,
      get refetches() {
        return refetches;
      },
      answer(snapshot: LiveSnapshot<State>) {
        pending.shift()?.(snapshot);
      },
    };
  }

  it('fails the attempt on a refusal during replay, drops the dependent held updates and recovers', async () => {
    const f = manual(
      resyncRetry({ schedule: retrySchedule({ delaysMs: [100], repeatLast: true }) })
    );
    let settled: 'resolved' | 'rejected' | undefined;
    void f.client.refresh().then(
      () => (settled = 'resolved'),
      () => (settled = 'rejected')
    );
    await f.clock.advanceBy(0);
    expect(f.refetches).toBe(1);
    // Held while the refetch is out: a good update, an unappliable one, and one after it.
    f.client.applyUpdate(updateOf(1, 0, 1));
    f.client.applyUpdate(bad(1, 1));
    f.client.applyUpdate(updateOf(1, 2, 3));
    f.answer(snapshotOf(0, 1, 0));
    await f.clock.advanceBy(0);
    // Update 1 applied on the snapshot, update 2 refused, update 3 (depends on 2) dropped.
    expect(f.applied).toEqual([1]);
    expect(f.client.stale).toBe(true);
    expect(settled).toBeUndefined();
    expect(f.failures.map((event) => event.attempt)).toEqual([1]);
    // No refetch until the policy's delay has passed.
    await f.clock.advanceBy(99);
    expect(f.refetches).toBe(1);
    await f.clock.advanceBy(1);
    expect(f.refetches).toBe(2);
    // The peer behaves again: the snapshot covers 2 and 3. Nothing is applied twice.
    f.answer(snapshotOf(3, 1, 3));
    await f.clock.advanceBy(0);
    expect(settled).toBe('resolved');
    expect(f.client.stale).toBe(false);
    expect(f.client.getSnapshot()).toEqual({ count: 3 });
    expect(f.applied).toEqual([1]);
    f.client.applyUpdate(updateOf(1, 3, 4));
    expect(f.applied).toEqual([1, 4]);
    f.client.dispose();
  });

  it('gives up like a failed refetch: stale, not holding, waiters rejected, next trigger restarts', async () => {
    const f = manual(resyncMarkStale());
    let outcome: string | undefined;
    void f.client.refresh().then(
      () => (outcome = 'resolved'),
      (error: Error) => (outcome = error.name)
    );
    await f.clock.advanceBy(0);
    f.client.applyUpdate(bad(1, 0));
    f.answer(snapshotOf(0, 1, 0));
    await f.clock.advanceBy(0);
    expect(outcome).toBe('UnsafePatchError');
    expect(f.client.stale).toBe(true);
    // Not holding: an update now applies directly, without a refetch.
    f.client.applyUpdate(updateOf(1, 0, 1));
    expect(f.applied).toEqual([1]);
    expect(f.refetches).toBe(1);
    // The next trigger starts a new episode.
    const again = f.client.refresh();
    await f.clock.advanceBy(0);
    expect(f.refetches).toBe(2);
    f.answer(snapshotOf(1, 1, 1));
    await expect(again).resolves.toBeUndefined();
    expect(f.client.stale).toBe(false);
    f.client.dispose();
  });

  it('ends a refusal backoff early only on refresh(); a peer cannot shorten it', async () => {
    for (const trigger of ['refresh', 'invalidate', 'overflow', 'repeated overflow'] as const) {
      const f = manual(
        resyncRetry({ schedule: retrySchedule({ delaysMs: [5_000], repeatLast: true }) })
      );
      // Two refusals in a row outside an episode: the second episode starts with a wait.
      f.client.applyUpdate(bad(1, 0));
      await f.clock.advanceBy(0);
      f.answer(snapshotOf(0, 1, 0));
      await f.clock.advanceBy(0);
      f.client.applyUpdate(bad(1, 0));
      await f.clock.advanceBy(10);
      expect(f.refetches).toBe(1);
      if (trigger === 'refresh') void f.client.refresh();
      else if (trigger === 'invalidate') f.client.invalidate();
      else {
        const floods = trigger === 'overflow' ? 1 : 5;
        for (let flood = 0; flood < floods; flood += 1)
          for (let i = 0; i <= 1_000; i += 1) f.client.applyUpdate(updateOf(1, i, i + 1));
      }
      await f.clock.advanceBy(0);
      if (trigger === 'refresh') {
        // A local request: refetch now.
        expect(f.refetches, trigger).toBe(2);
      } else {
        // Peer-reachable triggers: the resync stays needed but waits out the backoff.
        expect(f.refetches, trigger).toBe(1);
        await f.clock.advanceBy(4_989);
        expect(f.refetches, trigger).toBe(1);
        await f.clock.advanceBy(1);
        expect(f.refetches, trigger).toBe(2);
      }
      f.answer(snapshotOf(9, 1, 9));
      await f.clock.advanceBy(0);
      expect(f.client.stale, trigger).toBe(false);
      // The wait left no timer behind: its delay passing triggers nothing.
      await f.clock.advanceBy(10_000);
      expect(f.refetches, trigger).toBe(2);
      f.client.dispose();
    }
  });

  it('discards what is still held when a replay stops, instead of one refetch per held frame', async () => {
    const f = manual(resyncRetry());
    void f.client.refresh();
    await f.clock.advanceBy(0);
    // While the refetch is out, the peer sends 500 frames that all leave a gap.
    for (let i = 0; i < 500; i += 1) f.client.applyUpdate(updateOf(1, 100 + i, i));
    f.answer(snapshotOf(0, 1, 0));
    await f.clock.advanceBy(0);
    // The first gap stops the replay; one more refetch covers every held frame.
    expect(f.refetches).toBe(2);
    f.answer(snapshotOf(7, 1, 7));
    await f.clock.advanceBy(0);
    expect(f.refetches).toBe(2);
    expect(f.client.stale).toBe(false);
    f.client.dispose();
  });

  it('reports nothing more after dispose() from a callback during a replay refusal', async () => {
    const clock = createManualClock();
    const pending: Array<(snapshot: LiveSnapshot<State>) => void> = [];
    const failures: WireResyncFailedEvent[] = [];
    const policy = vi.fn(resyncRetry());
    const client: LiveStateClient<State> = new LiveStateClient<State>(
      stateSchema,
      () => new Promise<LiveSnapshot<State>>((resolve) => pending.push(resolve)),
      () => {},
      {
        clock,
        onResyncFailed: policy,
        instrumentation: {
          resync: (event) => {
            if (event.reason === 'patch-failed') client.dispose();
          },
          resyncFailed: (event) => failures.push(event),
        },
      }
    );
    client.seed(snapshotOf(0, 1, 0));
    const refreshed = client.refresh().catch((error: Error) => error.message);
    await clock.advanceBy(0);
    client.applyUpdate(bad(1, 0));
    pending.shift()?.(snapshotOf(0, 1, 0));
    await clock.advanceBy(0);
    expect(await refreshed).toMatch(/disposed/);
    expect(failures).toEqual([]);
    expect(policy).not.toHaveBeenCalled();
  });
});
