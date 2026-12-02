import type { Stats } from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { Clock, TimerHandle } from '@emdash/shared/scheduling';
import { createManualClock } from '@emdash/shared/testing';
import type parcelWatcher from '@parcel/watcher';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WatchHandle } from '#services/fs-watch/api';
import { nativeWatchBackend } from './native-backend';
import type { ParcelSubscribeFn } from './native-watch';
import { createWatchService } from './watch-service';

/**
 * Randomized check of the native backend's start queue and kept starts: requests, start timeouts,
 * cancellations, takeovers, native results (resolve, reject), native errors and root deletes,
 * expiry and dispose, for two watch keys on one root. Seeds: FS_WATCH_RANDOM_SEEDS (default 1,000).
 */
const SEEDS = Number(process.env['FS_WATCH_RANDOM_SEEDS'] ?? 1_000);
const ROOT = '/fuzz/root';
const KEYS = [['alpha/**'], ['beta/**']] as const;
const STEPS = 40;

type NativeCall = {
  key: number;
  callback: parcelWatcher.SubscribeCallback;
  state: 'running' | 'resolved' | 'rejected';
  resolve: () => void;
  reject: () => void;
  unsubscribes: number;
  /** An error or root delete was delivered while nobody was watching this key. */
  deadWhileUnowned: boolean;
  /** An error or root delete was delivered at all. */
  broken: boolean;
};

type Consumer = {
  key: number;
  handle: WatchHandle;
  state: 'pending' | 'ready' | 'failed' | 'released';
  received: string[];
};

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A clock that knows which of its timers are still pending. */
function trackedClock(): {
  clock: Clock;
  pending: () => number;
  advanceBy: (ms: number) => Promise<void>;
} {
  const manual = createManualClock();
  const live = new Set<TimerHandle>();
  const clock: Clock = {
    now: () => manual.now(),
    schedule(delayMs, callback, options) {
      const handle = manual.schedule(
        delayMs,
        () => {
          live.delete(wrapped);
          callback();
        },
        options
      );
      const wrapped: TimerHandle = {
        get active() {
          return handle.active;
        },
        dispose() {
          live.delete(wrapped);
          handle.dispose();
        },
      } as TimerHandle;
      live.add(wrapped);
      return wrapped;
    },
    sleep: (delayMs, options) => manual.sleep(delayMs, options),
  };
  return { clock, pending: () => live.size, advanceBy: (ms) => manual.advanceBy(ms) };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 60; index += 1) await Promise.resolve();
}

async function runSeed(seed: number): Promise<string[]> {
  const next = random(seed);
  const pick = <T>(items: readonly T[]): T | undefined =>
    items.length === 0 ? undefined : items[Math.floor(next() * items.length)];
  const violations: string[] = [];
  const { clock, pending, advanceBy } = trackedClock();
  const calls: NativeCall[] = [];
  const subscribe = vi.fn<ParcelSubscribeFn>((_dir, callback, options) => {
    const key = options?.ignore?.[0] === 'alpha' ? 0 : 1;
    return new Promise<parcelWatcher.AsyncSubscription>((resolve, reject) => {
      const call: NativeCall = {
        key,
        callback,
        state: 'running',
        unsubscribes: 0,
        deadWhileUnowned: false,
        broken: false,
        resolve: () => {
          call.state = 'resolved';
          resolve({
            unsubscribe: async () => {
              call.unsubscribes += 1;
            },
          });
        },
        reject: () => {
          call.state = 'rejected';
          reject(new Error('native start failed'));
        },
      };
      calls.push(call);
    });
  });

  const consumers: Consumer[] = [];
  const backend = nativeWatchBackend({ subscribe, clock, platform: 'linux' });
  const service = createWatchService({ backend });
  const emitted = new Map<string, number>();
  let emits = 0;

  const live = (call: NativeCall) => call.state === 'resolved' && call.unsubscribes === 0;
  const watched = (key: number) =>
    consumers.some((consumer) => consumer.key === key && consumer.state === 'ready');

  const check = (step: string): void => {
    for (const key of [0, 1]) {
      const running = calls.filter((call) => call.key === key && call.state === 'running');
      if (running.length > 1)
        violations.push(`${step}: ${running.length} native starts for key ${key}`);
      const subscribed = calls.filter((call) => call.key === key && live(call));
      if (subscribed.length > 1) {
        violations.push(`${step}: ${subscribed.length} live subscriptions for key ${key}`);
      }
      const broken = calls.some((call) => call.key === key && call.broken);
      if (watched(key) && !broken && subscribed.length !== 1) {
        violations.push(
          `${step}: key ${key} is watched with ${subscribed.length} live subscriptions`
        );
      }
      if (watched(key) && subscribed.some((call) => call.deadWhileUnowned)) {
        violations.push(`${step}: key ${key} is watched through a dead subscription`);
      }
    }
    for (const call of calls) {
      if (call.unsubscribes > 1) violations.push(`${step}: subscription unsubscribed twice`);
      if (call.deadWhileUnowned && live(call)) {
        violations.push(`${step}: dead subscription kept`);
      }
    }
    for (const consumer of consumers) {
      for (const id of consumer.received) {
        const key = emitted.get(id);
        if (key !== undefined && key !== consumer.key)
          violations.push(`${step}: event for other key`);
      }
    }
  };

  // A start that never returns poisons the backend (the worker is replaced); the seed ends there.
  for (
    let index = 0;
    index < STEPS && violations.length === 0 && !backend.failureSignal.aborted;
    index += 1
  ) {
    const roll = next();
    let step = '';
    if (roll < 0.25) {
      const key = Math.floor(next() * 2);
      step = `request ${key}`;
      const consumer: Consumer = {
        key,
        state: 'pending',
        received: [],
        handle: service.watch(
          ROOT,
          (events) => {
            if (consumer.state === 'released') violations.push('event after release');
            consumer.received.push(...events.map((event) => event.path));
          },
          { ignore: [...KEYS[key]!] }
        ),
      };
      consumers.push(consumer);
      void consumer.handle.ready().then((result) => {
        if (consumer.state === 'pending') consumer.state = result.success ? 'ready' : 'failed';
      });
    } else if (roll < 0.4) {
      const consumer = pick(consumers.filter((c) => c.state !== 'released'));
      step = 'release';
      if (consumer) {
        consumer.state = 'released';
        await consumer.handle.release();
      }
    } else if (roll < 0.55) {
      const call = pick(calls.filter((c) => c.state === 'running'));
      step = 'native settle';
      if (call) (next() < 0.8 ? call.resolve : call.reject)();
    } else if (roll < 0.65) {
      const call = pick(calls.filter(live));
      step = 'native error or root delete';
      if (call) {
        if (!watched(call.key)) call.deadWhileUnowned = true;
        call.broken = true;
        if (next() < 0.5) call.callback(new Error('watcher error'), []);
        else call.callback(null, [{ type: 'delete', path: ROOT }]);
      }
    } else if (roll < 0.75) {
      const call = pick(calls.filter(live));
      step = 'emit';
      if (call) {
        const id = `${ROOT}/e${(emits += 1)}`;
        emitted.set(id, call.key);
        call.callback(null, [{ type: 'create', path: id }]);
      }
    } else {
      // The hang limit ends a seed (the worker would be replaced), so reach it rarely.
      const ms =
        next() < 0.03 ? 300_000 : pick([250, 1_000, 5_000, 9_999, 10_000, 30_000, 59_999, 60_000])!;
      step = `advance ${ms}`;
      await advanceBy(ms);
    }
    await flush();
    // A start past the hang limit poisons the backend: the worker is replaced, so stop checking.
    if (!backend.failureSignal.aborted) check(`seed ${seed} step ${index} (${step})`);
  }

  await service.dispose();
  await flush();
  // Nothing may stay scheduled, not even the hang limit of a start that has not returned.
  if (pending() > 0) violations.push(`seed ${seed}: ${pending()} timers pending after dispose`);
  for (const call of calls) if (call.state === 'running') call.resolve();
  await flush();
  for (const call of calls) {
    if (call.state === 'resolved' && call.unsubscribes !== 1) {
      violations.push(
        `seed ${seed}: after dispose a subscription was unsubscribed ${call.unsubscribes} times`
      );
    }
  }
  if (pending() > 0) violations.push(`seed ${seed}: ${pending()} timers pending after dispose`);
  return violations;
}

describe('native backend under random schedules', () => {
  let stat: ReturnType<typeof vi.spyOn>;
  beforeAll(() => {
    stat = vi.spyOn(fsPromises, 'stat').mockResolvedValue({} as Stats);
  });
  afterAll(() => stat.mockRestore());

  it(`keeps its invariants for ${SEEDS} seeds`, { timeout: 600_000 }, async () => {
    const failures: string[] = [];
    for (
      let seed = Number(process.env['FS_WATCH_RANDOM_FROM'] ?? 1);
      seed <= SEEDS && failures.length < 5;
      seed += 1
    ) {
      failures.push(...(await runSeed(seed)).slice(0, 1));
    }
    expect(failures).toEqual([]);
  });
});
