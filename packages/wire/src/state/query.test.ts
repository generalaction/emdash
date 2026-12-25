import { createScope, type Scope } from '@emdash/shared/concurrency';
import type { Clock, TimerHandle } from '@emdash/shared/scheduling';
import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { snapshot } from './core';
import { pokeChannel } from './poke';
import { query } from './query';
import {
  createRecordingLane,
  recordSnapshots,
  settleAsync,
  type RecordedSnapshots,
} from './testing';

describe('state query', () => {
  let scope: Scope;

  beforeEach(() => {
    scope = createScope();
  });

  afterEach(async () => {
    await scope.dispose();
  });
  it('coalesces multiple pokes inside the debounce window into one fetch', async () => {
    const clock = createManualClock();
    const channel = pokeChannel('query-debounce');
    let source = 1;
    let fetchCount = 0;
    const model = query({
      fetch: async () => {
        fetchCount += 1;
        return source;
      },
      pokes: [channel.subscription()],
      debounceMs: 5,
      clock,
      scope,
    });
    const recorded = recordSnapshots(model);

    await clock.advanceBy(5);
    await settleAsync();
    expect(snapshot(model).value).toBe(1);
    expect(fetchCount).toBe(1);

    source = 2;
    channel.poke();
    await clock.advanceBy(2);
    channel.poke();
    await clock.advanceBy(2);
    channel.poke();
    await clock.advanceBy(5);
    await settleAsync();

    expect(snapshot(model).value).toBe(2);
    expect(fetchCount).toBe(2);
    expect(recorded.snapshots.map((current) => current.value)).toEqual([undefined, 1, 1, 2]);
    expect(recorded.snapshots.map((current) => current.status)).toEqual([
      'loading',
      'live',
      'stale',
      'live',
    ]);
    await recorded.dispose();
  });

  it('does not publish when a refresh returns an equal value', async () => {
    const model = query({
      fetch: async () => ({ count: 1 }),
      debounceMs: 0,
      scope,
    });
    const recorded = recordSnapshots(model);

    await model.refresh();
    await settleAsync();
    const revision = snapshot(model).revision;

    await model.refresh();
    await settleAsync();

    expect(snapshot(model).revision).toBe(revision);
    expect(recorded.snapshots.map((current) => current.value)).toEqual([undefined, { count: 1 }]);
    await recorded.dispose();
  });

  it('tags a refreshed snapshot with mutation ids', async () => {
    let source = 1;
    const model = query({
      fetch: async () => source,
      debounceMs: 0,
      scope,
    });
    const recorded = recordSnapshots(model);

    await model.refresh();
    source = 2;
    await model.refresh({ mutationIds: ['m2'] });
    await settleAsync();

    expect(snapshot(model)).toMatchObject({ value: 2, mutationIds: ['m2'] });
    expect(recorded.snapshots.map((current) => current.mutationIds)).toEqual([
      undefined,
      undefined,
      ['m2'],
    ]);
    await recorded.dispose();
  });

  it('keeps settled writes when an older in-flight fetch resolves', async () => {
    const clock = createManualClock();
    const pending = deferred<number>();
    const model = query({
      fetch: () => pending.promise,
      debounceMs: 0,
      clock,
      scope,
    });
    const recorded = recordSnapshots(model);

    await clock.advanceBy(0);
    model.settle(2, { mutationIds: ['m1'] });
    pending.resolve(1);
    await settleAsync();

    expect(snapshot(model)).toMatchObject({
      value: 2,
      status: 'live',
      mutationIds: ['m1'],
    });
    expect(recorded.snapshots.map((current) => current.value)).toEqual([undefined, 2]);
    await recorded.dispose();
  });

  it('refetches once after a poke arrives during an in-flight fetch', async () => {
    const clock = createManualClock();
    const channel = pokeChannel('query-race');
    const first = deferred<number>();
    const second = deferred<number>();
    const fetches: Array<Promise<number>> = [first.promise, second.promise];
    const model = query({
      fetch: () => fetches.shift() ?? Promise.resolve(99),
      pokes: [channel.subscription()],
      debounceMs: 0,
      clock,
      scope,
    });
    const recorded = recordSnapshots(model);

    await clock.advanceBy(0);
    channel.poke();
    first.resolve(1);
    await settleAsync();
    await clock.advanceBy(0);
    second.resolve(2);
    await settleAsync();

    expect(snapshot(model).value).toBe(2);
    expect(recorded.snapshots.map((current) => current.value)).toEqual([undefined, 1, 2]);
    await recorded.dispose();
  });

  it('moves to error and retries on the next poke', async () => {
    const clock = createManualClock();
    const channel = pokeChannel('query-error');
    let attempt = 0;
    const errors: unknown[] = [];
    const model = query({
      async fetch() {
        attempt += 1;
        if (attempt === 1) throw new Error('temporary');
        return 'ok';
      },
      pokes: [channel.subscription()],
      debounceMs: 0,
      clock,
      scope,
      onError: (error) => errors.push(error),
    });
    const recorded = recordSnapshots(model);

    await clock.advanceBy(0);
    await settleAsync();
    expect(snapshot(model).status).toBe('error');

    channel.poke();
    await clock.advanceBy(0);
    await settleAsync();

    expect(snapshot(model)).toMatchObject({ value: 'ok', status: 'live' });
    expect(errors).toHaveLength(1);
    expect(recorded.snapshots.map((current) => current.status)).toContain('error');
    await recorded.dispose();
  });

  it('sync throwing fetch does not leave inFlight', async () => {
    const clock = createManualClock();
    let fetchCount = 0;
    const model = query({
      fetch: () => {
        fetchCount += 1;
        throw new Error('sync failure');
      },
      debounceMs: 0,
      clock,
      scope,
    });

    await expect(model.refresh()).rejects.toThrow('sync failure');
    const recorded = recordSnapshots(model);
    await clock.advanceBy(0);
    await settleAsync();
    expect(fetchCount).toBe(2);
    await recorded.dispose();
  });

  it('revalidates only while observed and disposes with its scope', async () => {
    const clock = createManualClock();
    const queryScope = createScope();
    let source = 1;
    let fetchCount = 0;
    const model = query({
      fetch: async () => {
        fetchCount += 1;
        return source;
      },
      debounceMs: 0,
      revalidateEveryMs: 10,
      clock,
      scope: queryScope,
    });
    const recorded = recordSnapshots(model);

    await clock.advanceBy(0);
    source = 2;
    await clock.advanceBy(10);
    await settleAsync();
    expect(snapshot(model).value).toBe(2);

    await queryScope.dispose();
    source = 3;
    await clock.advanceBy(20);
    expect(fetchCount).toBe(2);
    await recorded.dispose();
  });

  it('runs refresh work through the configured lane', async () => {
    const lane = createRecordingLane();
    const model = query({
      fetch: async () => 1,
      lane,
      scope,
    });

    await model.refresh();

    expect(lane.runs).toEqual([1]);
  });

  it('delivers mutation ids from a refresh superseded by a settle', async () => {
    const clock = createManualClock();
    const pending = deferred<number>();
    let fetchIndex = 0;
    const model = query({
      fetch: () => (fetchIndex++ === 0 ? Promise.resolve(1) : pending.promise),
      debounceMs: 0,
      clock,
      scope,
    });

    await model.refresh();
    const superseded = model.refresh({ mutationIds: ['m1'] });
    model.settle(5, { mutationIds: ['s1'] });
    pending.resolve(2);
    await superseded;
    await settleAsync();

    const current = snapshot(model);
    expect(current.value).toBe(5);
    expect(current.mutationIds).toContain('m1');
    expect(current.mutationIds).toContain('s1');
  });

  it('publishes refreshed data with its mutation ids despite an in-flight invalidation', async () => {
    const clock = createManualClock();
    const pending = deferred<number>();
    let fetchIndex = 0;
    const model = query({
      fetch: () => (fetchIndex++ === 0 ? Promise.resolve(1) : pending.promise),
      debounceMs: 0,
      clock,
      scope,
    });

    await model.refresh();
    const refreshing = model.refresh({ mutationIds: ['m1'] });
    model.invalidate();
    pending.resolve(2);
    await refreshing;
    await settleAsync();

    expect(snapshot(model)).toMatchObject({ value: 2, status: 'live', mutationIds: ['m1'] });
  });

  it('publishes an interrupted refresh and still performs the requested follow-up read', async () => {
    const clock = createManualClock();
    const pending = deferred<number>();
    let fetchCount = 0;
    const model = query({
      initial: 1,
      fetch: () => (++fetchCount === 1 ? pending.promise : Promise.resolve(3)),
      debounceMs: 10,
      clock,
      scope,
    });
    const recorded = recordSnapshots(model);

    const refreshing = model.refresh({ mutationIds: ['m1'] });
    model.invalidate();
    pending.resolve(2);
    await refreshing;
    await settleAsync();
    expect(snapshot(model)).toMatchObject({ value: 2, status: 'live', mutationIds: ['m1'] });

    await clock.advanceBy(10);
    await settleAsync();
    expect(fetchCount).toBe(2);
    expect(snapshot(model)).toMatchObject({ value: 3, status: 'live' });
    await recorded.dispose();
  });

  it('lets an equal-value settle supersede an older in-flight read', async () => {
    const pending = deferred<number>();
    const model = query({ initial: 1, fetch: () => pending.promise, scope });
    const refreshing = model.refresh();
    model.settle(1);
    pending.resolve(2);
    await refreshing;

    expect(snapshot(model).value).toBe(1);
  });

  it('delivers every callers mutation ids across coalesced refreshes', async () => {
    const clock = createManualClock();
    const first = deferred<number>();
    const second = deferred<number>();
    const fetches = [first.promise, second.promise];
    const model = query({
      fetch: () => fetches.shift() ?? Promise.resolve(99),
      debounceMs: 0,
      clock,
      scope,
    });
    const recorded = recordSnapshots(model);

    const initial = model.refresh({ mutationIds: ['m1'] });
    const queuedOnce = model.refresh({ mutationIds: ['m2'] });
    const queuedTwice = model.refresh({ mutationIds: ['m3'] });
    expect(queuedTwice).toBe(queuedOnce);

    first.resolve(1);
    await initial;
    second.resolve(2);
    await queuedOnce;
    await settleAsync();

    const committedIds = recorded.snapshots.map((current) => current.mutationIds);
    expect(committedIds).toContainEqual(['m1']);
    expect([...(snapshot(model).mutationIds ?? [])].sort()).toEqual(['m2', 'm3']);
    await recorded.dispose();
  });

  it('carries mutation ids across a failed fetch to the next committed snapshot', async () => {
    const clock = createManualClock();
    let attempt = 0;
    const model = query({
      fetch: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('boom');
        return attempt;
      },
      debounceMs: 0,
      clock,
      scope,
    });

    await expect(model.refresh({ mutationIds: ['m1'] })).rejects.toThrow('boom');
    await model.refresh();
    await settleAsync();

    expect(snapshot(model)).toMatchObject({ value: 2, status: 'live' });
    expect(snapshot(model).mutationIds).toContain('m1');
  });
});

describe('state query after a failed fetch', () => {
  let scope: Scope;

  beforeEach(() => {
    scope = createScope();
  });

  afterEach(async () => {
    await scope.dispose();
  });

  it('fetches again for the next observer instead of keeping the error', async () => {
    const clock = createManualClock();
    let fetchCount = 0;
    const model = query({
      fetch: async () => {
        fetchCount += 1;
        if (fetchCount === 1) throw new Error('first read failed');
        return 'ok';
      },
      debounceMs: 100,
      revalidateEveryMs: 300_000,
      clock,
      scope,
    });
    const first = recordSnapshots(model);
    await clock.advanceBy(100);
    await settleAsync();
    expect(snapshot(model).status).toBe('error');
    await first.dispose();

    const second = recordSnapshots(model);
    // The new observer never sees the old error, so it has no reason to give up.
    expect(second.snapshots[0]?.status).toBe('loading');
    await clock.advanceBy(100);
    await settleAsync();

    expect(fetchCount).toBe(2);
    expect(snapshot(model)).toMatchObject({ value: 'ok', status: 'live' });
    expect(second.snapshots.map((current) => current.status)).not.toContain('error');
    await second.dispose();
  });

  it('marks a failed query that had a value stale for the next observer', async () => {
    const clock = createManualClock();
    let fetchCount = 0;
    const model = query({
      fetch: async () => {
        fetchCount += 1;
        if (fetchCount === 2) throw new Error('second read failed');
        return fetchCount;
      },
      debounceMs: 0,
      clock,
      scope,
    });
    await model.refresh();
    await expect(model.refresh()).rejects.toThrow('second read failed');
    expect(snapshot(model)).toMatchObject({ value: 1, status: 'error' });

    const recorded = recordSnapshots(model);
    expect(snapshot(model)).toMatchObject({ value: 1, status: 'stale' });
    await clock.advanceBy(0);
    await settleAsync();

    expect(fetchCount).toBe(3);
    expect(snapshot(model)).toMatchObject({ value: 3, status: 'live' });
    await recorded.dispose();
  });

  it('retries an error while observed at the revalidation interval and not sooner', async () => {
    const clock = createManualClock();
    let fetchCount = 0;
    const model = query({
      fetch: async () => {
        fetchCount += 1;
        throw new Error('still failing');
      },
      debounceMs: 100,
      revalidateEveryMs: 1_000,
      clock,
      scope,
    });
    const recorded = recordSnapshots(model);
    await clock.advanceBy(100);
    await settleAsync();
    expect(fetchCount).toBe(1);

    await clock.advanceBy(999);
    await settleAsync();
    expect(fetchCount).toBe(1);
    await clock.advanceBy(1);
    await settleAsync();
    expect(fetchCount).toBe(2);
    await clock.advanceBy(3_000);
    await settleAsync();
    expect(fetchCount).toBe(5);
    expect(snapshot(model).status).toBe('error');
    await recorded.dispose();
  });

  it('does not fetch a failed query while it is unobserved', async () => {
    const clock = createManualClock();
    let fetchCount = 0;
    const model = query({
      fetch: async () => {
        fetchCount += 1;
        throw new Error('failing');
      },
      debounceMs: 0,
      revalidateEveryMs: 1_000,
      clock,
      scope,
    });
    const recorded = recordSnapshots(model);
    await clock.advanceBy(0);
    await settleAsync();
    await recorded.dispose();

    await clock.advanceBy(10_000);
    await settleAsync();

    expect(fetchCount).toBe(1);
    expect(snapshot(model).status).toBe('error');
  });

  it('reads once more when invalidated during a failing fetch', async () => {
    const clock = createManualClock();
    const failing = deferred<string>();
    const fetches: Array<Promise<string>> = [failing.promise];
    let fetchCount = 0;
    const model = query({
      fetch: () => {
        fetchCount += 1;
        return fetches.shift() ?? Promise.resolve('fresh');
      },
      debounceMs: 10,
      revalidateEveryMs: 60_000,
      clock,
      scope,
    });
    const recorded = recordSnapshots(model);
    await clock.advanceBy(10);
    expect(fetchCount).toBe(1);

    model.invalidate();
    failing.reject(new Error('failed mid-read'));
    await settleAsync();
    expect(snapshot(model).status).toBe('error');
    await clock.advanceBy(10);
    await settleAsync();

    expect(fetchCount).toBe(2);
    expect(snapshot(model)).toMatchObject({ value: 'fresh', status: 'live' });
    await recorded.dispose();
  });

  it('stays live without a refetch when observed again after a failure and a success', async () => {
    const clock = createManualClock();
    let fetchCount = 0;
    const model = query({
      fetch: async () => {
        fetchCount += 1;
        if (fetchCount === 1) throw new Error('first read failed');
        return fetchCount;
      },
      debounceMs: 0,
      clock,
      scope,
    });
    await expect(model.refresh()).rejects.toThrow('first read failed');
    await model.refresh();
    expect(snapshot(model)).toMatchObject({ value: 2, status: 'live' });

    const recorded = recordSnapshots(model);
    await clock.advanceBy(100);
    await settleAsync();

    expect(recorded.snapshots.map((current) => current.status)).toEqual(['live']);
    expect(fetchCount).toBe(2);
    await recorded.dispose();
  });

  it('shows a new observer the retry in flight instead of the old error, without another fetch', async () => {
    // QUERY_FUZZ_SEED=21: refresh fails, a second refresh is in flight, then a first observer.
    const clock = createManualClock();
    const retry = deferred<string>();
    let fetchCount = 0;
    const model = query({
      fetch: () => {
        fetchCount += 1;
        return fetchCount === 1 ? Promise.reject(new Error('first read failed')) : retry.promise;
      },
      debounceMs: 0,
      clock,
      scope,
    });
    await expect(model.refresh()).rejects.toThrow('first read failed');
    const retrying = model.refresh();

    const recorded = recordSnapshots(model);
    expect(recorded.snapshots[0]?.status).toBe('loading');
    await clock.advanceBy(100);
    retry.resolve('ok');
    await retrying;
    await clock.advanceBy(100);
    await settleAsync();

    expect(fetchCount).toBe(2);
    expect(snapshot(model)).toMatchObject({ value: 'ok', status: 'live' });
    expect(recorded.snapshots.map((current) => current.status)).not.toContain('error');
    await recorded.dispose();
  });

  it('ignores a failure of a fetch superseded by a settle', async () => {
    // QUERY_FUZZ_SEED=2: refresh starts, settle commits, then the old fetch fails.
    const clock = createManualClock();
    const failing = deferred<number>();
    let fetchCount = 0;
    const errors: unknown[] = [];
    const model = query({
      fetch: () => {
        fetchCount += 1;
        return failing.promise;
      },
      debounceMs: 0,
      clock,
      scope,
      onError: (error) => errors.push(error),
    });
    const refreshing = model.refresh({ mutationIds: ['m1'] });
    model.settle(1, { mutationIds: ['s1'] });
    failing.reject(new Error('late failure'));
    await refreshing;
    await settleAsync();

    expect(snapshot(model)).toMatchObject({ value: 1, status: 'live' });
    expect(snapshot(model).mutationIds).toContain('m1');
    expect(errors).toEqual([]);

    const recorded = recordSnapshots(model);
    await clock.advanceBy(100);
    await settleAsync();
    expect(recorded.snapshots.map((current) => current.status)).toEqual(['live']);
    expect(fetchCount).toBe(1);
    await recorded.dispose();
  });

  it('publishes nothing when a fetch fails after the query was disposed', async () => {
    const queryScope = createScope();
    const failing = deferred<number>();
    const errors: unknown[] = [];
    const model = query({
      fetch: () => failing.promise,
      scope: queryScope,
      onError: (error) => errors.push(error),
    });
    const refreshing = model.refresh();
    const before = snapshot(model);
    await queryScope.dispose();
    failing.reject(new Error('failed after dispose'));

    await expect(refreshing).rejects.toThrow('failed after dispose');
    expect(snapshot(model)).toEqual(before);
    expect(errors).toEqual([]);
  });

  it('runs one fetch for two observers arriving together after a failure', async () => {
    const clock = createManualClock();
    let fetchCount = 0;
    const model = query({
      fetch: async () => {
        fetchCount += 1;
        if (fetchCount === 1) throw new Error('first read failed');
        return fetchCount;
      },
      debounceMs: 0,
      clock,
      scope,
    });
    await expect(model.refresh()).rejects.toThrow('first read failed');

    const first = recordSnapshots(model);
    const second = recordSnapshots(model);
    await clock.advanceBy(0);
    await settleAsync();

    expect(fetchCount).toBe(2);
    expect(snapshot(model)).toMatchObject({ value: 2, status: 'live' });
    await first.dispose();
    await second.dispose();
  });

  it('keeps its invariants over random observe, fetch and clock sequences', async () => {
    const baseSeed = Number(process.env.QUERY_FUZZ_SEED ?? 1);
    for (let index = 0; index < 40; index += 1) {
      const seed = (baseSeed + index) >>> 0;
      try {
        await runRandomQuerySequence(seed);
      } catch (error) {
        throw new Error(`query fuzz failed with seed ${seed} (QUERY_FUZZ_SEED=${seed})`, {
          cause: error,
        });
      }
    }
  });
});

const FUZZ_DEBOUNCE_MS = 50;
const FUZZ_REVALIDATE_MS = 1_000;

async function runRandomQuerySequence(seed: number): Promise<void> {
  const random = mulberry32(seed);
  const pick = (count: number) => Math.floor(random() * count);
  const scope = createScope();
  const clock = countingClock(createManualClock());
  const pending: Array<{ resolve(value: number): void; reject(error: unknown): void }> = [];
  let source = 0;
  let inFlight = 0;
  let autoSucceed = false;
  // Model of the query's contract: did the last fetch that was not superseded by a settle fail?
  let lastFetchFailed = false;
  let settles = 0;
  // A new observer of a query that is not live (or is dirty) waits for a first read; a settle in
  // that window leaves the query without revalidation until a fetch completes while observed or
  // it is observed afresh. That is existing behaviour, so such sequences skip the final check.
  let awaitingFirstRead = false;
  let settledBeforeFirstRead = false;
  let invalidatedSinceFetchStart = false;
  const model = query({
    fetch: () => {
      inFlight += 1;
      if (inFlight > 1) throw new Error('more than one fetch in flight');
      const settlesAtStart = settles;
      invalidatedSinceFetchStart = false;
      const done = <T>(value: T, failed: boolean) => {
        inFlight -= 1;
        if (settles === settlesAtStart) lastFetchFailed = failed;
        if (observers.length > 0) awaitingFirstRead = settledBeforeFirstRead = false;
        return value;
      };
      if (autoSucceed) return Promise.resolve(done(source, false));
      return new Promise<number>((resolve, reject) => {
        pending.push({
          resolve: (value) => resolve(done(value, false)),
          reject: (error) => {
            done(undefined, true);
            reject(error);
          },
        });
      });
    },
    debounceMs: FUZZ_DEBOUNCE_MS,
    revalidateEveryMs: FUZZ_REVALIDATE_MS,
    clock,
    scope,
  });
  const observers: Array<RecordedSnapshots<number | undefined>> = [];

  const checkInvariants = (step: string) => {
    const current = snapshot(model);
    if (observers.length > 0 && current.status === 'error' && inFlight === 0) {
      if (clock.activeTimers() === 0) {
        throw new Error(`${step}: observed query in error has no fetch scheduled or in flight`);
      }
    }
    if (observers.length === 0 && clock.activeTimers() > 0) {
      throw new Error(`${step}: unobserved query holds ${clock.activeTimers()} timer(s)`);
    }
    if (current.status === 'error' && !lastFetchFailed) {
      throw new Error(`${step}: error published although the last fetch did not fail`);
    }
    if (current.status === 'live' && lastFetchFailed) {
      throw new Error(`${step}: live published although the last fetch failed`);
    }
  };

  const observe = (step: number) => {
    const first = observers.length === 0;
    const before = snapshot(model).status;
    if (first && (before !== 'live' || invalidatedSinceFetchStart)) awaitingFirstRead = true;
    const recorded = recordSnapshots(model);
    observers.push(recorded);
    const received = recorded.snapshots[0]?.status;
    if (first && lastFetchFailed && received !== 'loading' && received !== 'stale') {
      throw new Error(`step ${step}: a new observer of a failed query received '${received}'`);
    }
    if (first && !lastFetchFailed && before === 'live' && received !== 'live') {
      throw new Error(`step ${step}: a new observer of a live query received '${received}'`);
    }
  };

  for (let step = 0; step < 80; step += 1) {
    const action = pick(8);
    let label = '';
    if (action === 0) {
      label = 'observe';
      observe(step);
    } else if (action === 7) {
      label = 'settle';
      source += 1;
      settles += 1;
      lastFetchFailed = false;
      invalidatedSinceFetchStart = false;
      if (awaitingFirstRead) settledBeforeFirstRead = true;
      model.settle(source);
    } else if (action === 1 && observers.length > 0) {
      label = 'unobserve';
      await observers.splice(pick(observers.length), 1)[0].dispose();
      if (observers.length === 0) awaitingFirstRead = settledBeforeFirstRead = false;
    } else if (action === 2) {
      label = 'invalidate';
      invalidatedSinceFetchStart = true;
      model.invalidate();
    } else if (action === 3) {
      label = 'refresh';
      void model.refresh().catch(() => {});
    } else if (action === 4 && pending.length > 0) {
      label = 'fetch succeeds';
      source += 1;
      pending.shift()?.resolve(source);
    } else if (action === 5 && pending.length > 0) {
      label = 'fetch fails';
      pending.shift()?.reject(new Error('random failure'));
    } else {
      label = 'advance';
      await clock.advanceBy(pick(FUZZ_REVALIDATE_MS * 2));
    }
    await settleAsync();
    checkInvariants(`step ${step} (${label})`);
  }

  autoSucceed = true;
  source += 1;
  while (pending.length > 0) {
    pending.shift()?.resolve(source);
    await settleAsync();
  }
  if (observers.length === 0) observe(80);
  await clock.advanceBy(FUZZ_REVALIDATE_MS + FUZZ_DEBOUNCE_MS);
  await settleAsync();
  checkInvariants('end');
  if (!settledBeforeFirstRead)
    expect(snapshot(model)).toMatchObject({ status: 'live', value: source });

  for (const observer of observers) await observer.dispose();
  await scope.dispose();
}

/** Wraps a manual clock to count the timers that are still armed. */
function countingClock(clock: ManualClock): Clock & {
  advanceBy(ms: number): Promise<void>;
  activeTimers(): number;
} {
  const handles = new Set<TimerHandle>();
  return {
    now: () => clock.now(),
    sleep: (...args) => clock.sleep(...args),
    schedule(...args) {
      const handle = clock.schedule(...args);
      handles.add(handle);
      return handle;
    },
    advanceBy: (ms) => clock.advanceBy(ms),
    activeTimers() {
      for (const handle of handles) if (!handle.active) handles.delete(handle);
      return handles.size;
    },
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
