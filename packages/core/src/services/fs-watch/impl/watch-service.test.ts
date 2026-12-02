import type { Stats } from 'node:fs';
import fsPromises, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { err, ok } from '@emdash/shared';
import type { Scope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import type parcelWatcher from '@parcel/watcher';
import { describe, expect, it, vi } from 'vitest';
import { requireWatchReady, type WatchEvent } from '#services/fs-watch/api';
import type { WatchBackend, WatchKey, WatchSink } from './backend';
import { nativeWatchBackend } from './native-backend';
import type { ParcelSubscribeFn } from './native-watch';
import { realpathOrResolve } from './paths';
import { createWatchService } from './watch-service';

const NATIVE_START_TIMEOUT_MS = 10_000;
const NATIVE_HANG_MS = 5 * 60_000;
const UNCLAIMED_START_TTL_MS = 60_000;

/** Makes NativeWatch's preflight `fs.stat` settle within microtasks, so queue checks are exact. */
function immediateStat() {
  return vi.spyOn(fsPromises, 'stat').mockResolvedValue({} as Stats);
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

async function eventually<T>(
  read: () => T | undefined,
  timeoutMs = 5_000,
  intervalMs = 50
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('Timed out waiting for condition');
}

describe('createWatchService', () => {
  it('shares a backend subscription by normalized root and ignore set', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-fs-watch-engine-'));
    const backend = new FakeWatchBackend();
    const service = createWatchService({ backend });
    const firstEvents: WatchEvent[] = [];
    const secondEvents: WatchEvent[] = [];

    try {
      const first = service.watch(root, (events) => firstEvents.push(...events), {
        ignore: ['b', 'a'],
      });
      const second = service.watch(root, (events) => secondEvents.push(...events), {
        ignore: ['a', 'b'],
      });
      await expect(Promise.all([first.ready(), second.ready()])).resolves.toEqual([
        ok(undefined),
        ok(undefined),
      ]);

      expect(backend.subscribeCount).toBe(1);
      backend.emit({ root, ignore: ['a', 'b'], backend: 'auto' }, [
        { kind: 'create', path: path.join(root, 'a') },
      ]);
      expect(firstEvents).toHaveLength(1);
      expect(secondEvents).toHaveLength(1);

      await first.release();
      backend.emit({ root, ignore: ['a', 'b'], backend: 'auto' }, [
        { kind: 'update', path: path.join(root, 'b') },
      ]);
      expect(firstEvents).toHaveLength(1);
      expect(secondEvents).toHaveLength(2);

      await second.release();
      expect(backend.activeCount).toBe(0);
    } finally {
      await service.dispose();
    }
  });

  it('keeps watches with different backend preferences on separate subscriptions', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-fs-watch-backend-'));
    const backend = new FakeWatchBackend();
    const service = createWatchService({ backend });
    const pinnedEvents: WatchEvent[] = [];
    const defaultEvents: WatchEvent[] = [];

    try {
      const pinned = service.watch(root, (events) => pinnedEvents.push(...events), {
        ignore: ['a'],
        backend: 'os',
      });
      const defaulted = service.watch(root, (events) => defaultEvents.push(...events), {
        ignore: ['a'],
      });
      await requireWatchReady(pinned);
      await requireWatchReady(defaulted);

      expect(backend.subscribeCount).toBe(2);
      backend.emit({ root, ignore: ['a'], backend: 'os' }, [
        { kind: 'create', path: path.join(root, 'b') },
      ]);
      expect(pinnedEvents).toHaveLength(1);
      expect(defaultEvents).toHaveLength(0);

      await pinned.release();
      await defaulted.release();
      expect(backend.activeCount).toBe(0);
    } finally {
      await service.dispose();
    }
  });

  it.each([
    { platform: 'linux', backend: 'os', expected: { ignore: ['objects'], backend: 'inotify' } },
    { platform: 'win32', backend: 'os', expected: { ignore: ['objects/**'], backend: 'windows' } },
    { platform: 'darwin', backend: 'os', expected: { ignore: ['objects/**'] } },
    { platform: 'linux', backend: undefined, expected: { ignore: ['objects'] } },
    { platform: 'win32', backend: 'auto', expected: { ignore: ['objects/**'] } },
  ] as const)(
    'maps backend preference $backend to the Parcel backend on $platform',
    async ({ platform, backend, expected }) => {
      const root = await mkdtemp(path.join(tmpdir(), 'emdash-native-backend-'));
      const unsubscribe = vi.fn(async () => {});
      const subscribe = vi.fn<ParcelSubscribeFn>(async () => ({ unsubscribe }));
      const service = createWatchService({
        backend: nativeWatchBackend({ subscribe, platform }),
      });

      try {
        const handle = service.watch(root, () => {}, { ignore: ['objects/**'], backend });
        await requireWatchReady(handle);

        expect(subscribe).toHaveBeenCalledOnce();
        expect(subscribe.mock.calls[0]?.[0]).toBe(realpathOrResolve(root));
        expect(subscribe.mock.calls[0]?.[2]).toEqual(expected);
        await handle.release();
        expect(unsubscribe).toHaveBeenCalledOnce();
      } finally {
        await service.dispose();
      }
    }
  );

  it('applies debounce per consumer and forwards resync signals', async () => {
    vi.useFakeTimers();
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-fs-watch-debounce-'));
    const backend = new FakeWatchBackend();
    const service = createWatchService({ backend });
    const events: WatchEvent[] = [];
    let resyncs = 0;

    try {
      const handle = service.watch(root, (batch) => events.push(...batch), {
        debounceMs: 10,
        onResync: () => {
          resyncs += 1;
        },
      });
      await expect(handle.ready()).resolves.toEqual(ok(undefined));

      backend.emit({ root, ignore: [], backend: 'auto' }, [
        { kind: 'create', path: path.join(root, 'first') },
        { kind: 'update', path: path.join(root, 'second') },
      ]);
      expect(events).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(10);
      expect(events).toHaveLength(2);

      backend.resync({ root, ignore: [], backend: 'auto' });
      expect(resyncs).toBe(1);

      await handle.release();
    } finally {
      vi.useRealTimers();
      await service.dispose();
    }
  });

  it('emits real file events through ref-counted native leases', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-shared-watch-'));
    const watch = createNativeWatchService();
    const firstEvents: WatchEvent[] = [];
    const secondEvents: WatchEvent[] = [];

    try {
      const first = watch.watch(root, (events) => firstEvents.push(...events));
      const second = watch.watch(root, (events) => secondEvents.push(...events));
      await expect(Promise.all([first.ready(), second.ready()])).resolves.toEqual([
        ok(undefined),
        ok(undefined),
      ]);

      const file = path.join(root, 'created.txt');
      await writeFile(file, 'watch me\n', 'utf8');

      await eventually(() =>
        firstEvents.some((event) => path.basename(event.path) === 'created.txt') ? true : undefined
      );
      expect(secondEvents.some((event) => path.basename(event.path) === 'created.txt')).toBe(true);
      const createdEvent = firstEvents.find((event) => path.basename(event.path) === 'created.txt');
      expect(createdEvent).toMatchObject({
        kind: 'create',
        path: expect.any(String),
      });
      expect(path.isAbsolute(createdEvent?.path ?? '')).toBe(true);
      expect(firstEvents[0]).not.toHaveProperty('type');
      expect(firstEvents[0]).not.toHaveProperty('entryType');

      await first.release();
      const secondOnlyFile = path.join(root, 'second-only.txt');
      await writeFile(secondOnlyFile, 'still watching\n', 'utf8');
      await eventually(() =>
        secondEvents.some((event) => path.basename(event.path) === 'second-only.txt')
          ? true
          : undefined
      );
      expect(firstEvents.some((event) => path.basename(event.path) === 'second-only.txt')).toBe(
        false
      );

      await second.release();
    } finally {
      await watch.dispose();
    }
  });

  it('keeps the shared subscription alive across concurrent release/re-watch', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-shared-watch-relock-'));
    const watch = createNativeWatchService();
    const events: WatchEvent[] = [];

    try {
      const first = watch.watch(root, () => {});
      await expect(first.ready()).resolves.toEqual(ok(undefined));
      await first.release();
      const second = watch.watch(root, (incoming) => events.push(...incoming));
      await expect(second.ready()).resolves.toEqual(ok(undefined));

      await writeFile(path.join(root, 'after-rewatch.txt'), 'hi\n', 'utf8');
      await eventually(() =>
        events.some((event) => path.basename(event.path) === 'after-rewatch.txt') ? true : undefined
      );
      await second.release();
    } finally {
      await watch.dispose();
    }
  });

  it('surfaces watcher subscription failures through ready()', async () => {
    const root = path.join(tmpdir(), `emdash-shared-watch-missing-${Date.now()}`);
    const watch = createNativeWatchService();

    try {
      const handle = watch.watch(root, () => {});

      const failed = await handle.ready();
      expect(failed.success).toBe(false);
      await handle.release();

      await mkdir(root, { recursive: true });
      const recovered = watch.watch(root, () => {});
      await expect(recovered.ready()).resolves.toEqual(ok(undefined));
      await recovered.release();
    } finally {
      await watch.dispose();
    }
  });

  it('reports watcher subscription failures while ready() fulfills with a failure Result', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-watch-error-'));
    const backend = new DeferredWatchBackend();
    const service = createWatchService({ backend });
    const onError = vi.fn();

    try {
      const handle = service.watch(root, () => {}, { onError });
      const attempt = await eventually(() => backend.attempts[0]);
      const failure = new Error('watch attach failed');

      attempt.ready.reject(failure);

      await expect(handle.ready()).resolves.toEqual(err(failure));
      await expect(requireWatchReady(handle)).rejects.toBe(failure);
      expect(onError).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledWith(failure);
      await handle.release();
    } finally {
      await service.dispose();
    }
  });

  it('does not emit an unhandled rejection when ready() is not awaited', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-watch-unhandled-'));
    const backend = new DeferredWatchBackend();
    const service = createWatchService({ backend });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);

    try {
      const handle = service.watch(root, () => {});
      const attempt = await eventually(() => backend.attempts[0]);
      const failure = new Error('watch attach failed');

      attempt.ready.reject(failure);
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
      await expect(handle.ready()).resolves.toEqual(err(failure));
      await handle.release();
    } finally {
      process.off('unhandledRejection', unhandled);
      await service.dispose();
    }
  });

  it('suppresses watcher subscription errors after release', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-watch-released-'));
    const backend = new DeferredWatchBackend();
    const service = createWatchService({ backend });
    const onError = vi.fn();

    try {
      const handle = service.watch(root, () => {}, { onError });
      const attempt = await eventually(() => backend.attempts[0]);
      const failure = new Error('watch attach failed after release');

      await handle.release();
      attempt.ready.reject(failure);

      const result = await handle.ready();
      expect(result.success).toBe(false);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await service.dispose();
    }
  });

  it('contains errors thrown by the attach-failure observer', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-watch-error-observer-'));
    const backend = new DeferredWatchBackend();
    const service = createWatchService({ backend });
    const failure = new Error('watch attach failed');

    try {
      const handle = service.watch(root, () => {}, {
        onError: () => {
          throw new Error('observer failed');
        },
      });
      const attempt = await eventually(() => backend.attempts[0]);

      attempt.ready.reject(failure);

      await expect(handle.ready()).resolves.toEqual(err(failure));
    } finally {
      await service.dispose();
    }
  });

  it('evicts a failed startup so the next watch makes a fresh attempt', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-watch-retry-'));
    const backend = new DeferredWatchBackend();
    const service = createWatchService({ backend });
    const failure = new Error('watch attach failed');

    try {
      const first = service.watch(root, () => {});
      const firstReady = first.ready();
      const firstAttempt = await eventually(() => backend.attempts[0]);
      firstAttempt.ready.reject(failure);
      await expect(firstReady).resolves.toEqual(err(failure));
      await first.release();
      expect(backend.attempts).toHaveLength(1);
      expect(backend.attempts[0]?.disposed).toBe(true);

      const second = service.watch(root, () => {});
      const secondReady = second.ready();
      await eventually(() => backend.attempts[1]);
      backend.attempts[1]?.ready.resolve(undefined);
      await expect(secondReady).resolves.toEqual(ok(undefined));

      await second.release();
    } finally {
      await service.dispose();
    }
  });

  it('keeps the native backend healthy when an active startup is cancelled', async () => {
    const clock = createManualClock();
    const statNow = immediateStat();
    const activeRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-watch-active-'));
    const cancelledRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-watch-cancelled-'));
    const nextRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-watch-next-'));
    const cancelledSubscription = deferred<parcelWatcher.AsyncSubscription>();
    const activeUnsubscribe = vi.fn(async () => {});
    const cancelledUnsubscribe = vi.fn(async () => {});
    const nextUnsubscribe = vi.fn(async () => {});
    let activeCallback: Parameters<ParcelSubscribeFn>[1] | undefined;
    const subscribe = vi
      .fn<ParcelSubscribeFn>()
      .mockImplementationOnce((_root, callback) => {
        activeCallback = callback;
        return Promise.resolve({ unsubscribe: activeUnsubscribe });
      })
      .mockReturnValueOnce(cancelledSubscription.promise)
      .mockResolvedValueOnce({ unsubscribe: nextUnsubscribe });
    const backend = nativeWatchBackend({ subscribe, clock });
    const service = createWatchService({ backend });
    const activeEvents: WatchEvent[] = [];

    try {
      const active = service.watch(activeRoot, (events) => activeEvents.push(...events));
      await expect(active.ready()).resolves.toEqual(ok(undefined));

      const cancelled = service.watch(cancelledRoot, () => {});
      const cancelledReady = cancelled.ready();
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
      await cancelled.release();
      const cancelledResult = await cancelledReady;
      expect(cancelledResult.success).toBe(false);
      if (cancelledResult.success) throw new Error('Expected watch startup to be cancelled');
      expect(backend.failureSignal.aborted).toBe(false);

      const stillWatched = path.join(realpathOrResolve(activeRoot), 'still-watched');
      activeCallback?.(null, [{ type: 'update', path: stillWatched }]);
      expect(activeEvents).toEqual([{ kind: 'update', path: stillWatched }]);

      // The cancelled native call still holds the start queue until it returns.
      const next = service.watch(nextRoot, () => {});
      const nextReady = next.ready();
      await flushMicrotasks();
      expect(subscribe).toHaveBeenCalledTimes(2);

      cancelledSubscription.resolve({ unsubscribe: cancelledUnsubscribe });
      await expect(nextReady).resolves.toEqual(ok(undefined));
      expect(subscribe).toHaveBeenCalledTimes(3);
      // Nobody asked for the cancelled root again: its late result is dropped after a while.
      await clock.advanceBy(UNCLAIMED_START_TTL_MS);
      await vi.waitFor(() => expect(cancelledUnsubscribe).toHaveBeenCalledOnce());

      await active.release();
      await next.release();
      expect(activeUnsubscribe).toHaveBeenCalledOnce();
      expect(nextUnsubscribe).toHaveBeenCalledOnce();
    } finally {
      cancelledSubscription.resolve({ unsubscribe: cancelledUnsubscribe });
      statNow.mockRestore();
      await service.dispose();
    }
  });

  it('poisons the native backend when a cancelled startup never returns', async () => {
    const clock = createManualClock();
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-native-watch-cancelled-stuck-'));
    const subscription = deferred<parcelWatcher.AsyncSubscription>();
    const unsubscribe = vi.fn(async () => {});
    const subscribe = vi.fn().mockReturnValueOnce(subscription.promise);
    const backend = nativeWatchBackend({ subscribe, clock });
    const service = createWatchService({ backend });

    try {
      const handle = service.watch(root, () => {});
      const ready = handle.ready();
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
      await handle.release();
      await expect(ready).resolves.toMatchObject({ success: false });

      await clock.advanceTo(NATIVE_HANG_MS - 1);
      expect(backend.failureSignal.aborted).toBe(false);
      await clock.advanceTo(NATIVE_HANG_MS);
      expect(backend.failureSignal.reason).toMatchObject({
        name: 'NativeWatchHungError',
        message: expect.stringContaining(realpathOrResolve(root)),
      });

      subscription.resolve({ unsubscribe });
      await flushMicrotasks();
      await clock.advanceBy(UNCLAIMED_START_TTL_MS);
      await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce());
    } finally {
      subscription.resolve({ unsubscribe });
      await service.dispose();
    }
  });

  it('starts native subscriptions FIFO', async () => {
    // Real stats can finish in either order; the queue is FIFO from the moment a start asks for it.
    const statNow = immediateStat();
    const firstRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-queue-first-'));
    const secondRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-queue-second-'));
    const firstSubscription = deferred<parcelWatcher.AsyncSubscription>();
    const secondSubscription = deferred<parcelWatcher.AsyncSubscription>();
    const firstUnsubscribe = vi.fn(async () => {});
    const secondUnsubscribe = vi.fn(async () => {});
    const subscribe = vi
      .fn()
      .mockReturnValueOnce(firstSubscription.promise)
      .mockReturnValueOnce(secondSubscription.promise);
    const service = createWatchService({
      backend: nativeWatchBackend({ subscribe }),
    });

    try {
      const first = service.watch(firstRoot, () => {});
      const second = service.watch(secondRoot, () => {});
      const firstReady = first.ready();
      let secondSettled = false;
      const secondReady = second.ready().finally(() => {
        secondSettled = true;
      });

      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
      expect(subscribe.mock.calls[0]?.[0]).toBe(realpathOrResolve(firstRoot));
      expect(secondSettled).toBe(false);

      firstSubscription.resolve({ unsubscribe: firstUnsubscribe });
      await expect(firstReady).resolves.toEqual(ok(undefined));
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
      expect(subscribe.mock.calls[1]?.[0]).toBe(realpathOrResolve(secondRoot));
      secondSubscription.resolve({ unsubscribe: secondUnsubscribe });
      await expect(secondReady).resolves.toEqual(ok(undefined));

      await first.release();
      await second.release();
      expect(firstUnsubscribe).toHaveBeenCalledOnce();
      expect(secondUnsubscribe).toHaveBeenCalledOnce();
    } finally {
      statNow.mockRestore();
      await service.dispose();
    }
  });

  it('fails only a slow root; the next root starts once the slow call returns and stays live', async () => {
    const clock = createManualClock();
    const statNow = immediateStat();
    const slowRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-slow-'));
    const nextRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-next-'));
    const slowSubscription = deferred<parcelWatcher.AsyncSubscription>();
    const slowUnsubscribe = vi.fn(async () => {});
    const nextUnsubscribe = vi.fn(async () => {});
    let nextCallback: Parameters<ParcelSubscribeFn>[1] | undefined;
    const subscribe = vi
      .fn<ParcelSubscribeFn>()
      .mockReturnValueOnce(slowSubscription.promise)
      .mockImplementationOnce((_root, callback) => {
        nextCallback = callback;
        return Promise.resolve({ unsubscribe: nextUnsubscribe });
      });
    const backend = nativeWatchBackend({ subscribe, clock });
    const service = createWatchService({ backend });
    const nextEvents: WatchEvent[] = [];

    try {
      const slow = service.watch(slowRoot, () => {});
      let slowSettled = false;
      const slowReady = slow.ready().finally(() => {
        slowSettled = true;
      });
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
      const next = service.watch(nextRoot, (events) => nextEvents.push(...events));
      const nextReady = next.ready();

      await clock.advanceTo(NATIVE_START_TIMEOUT_MS - 1);
      await flushMicrotasks();
      expect(slowSettled).toBe(false);

      await clock.advanceTo(NATIVE_START_TIMEOUT_MS);
      const slowResult = await slowReady;
      expect(slowResult.success).toBe(false);
      if (slowResult.success) throw new Error('Expected the slow watch to fail');
      expect(slowResult.error).toMatchObject({
        name: 'NativeWatchStartupTimeoutError',
        message: expect.stringContaining(realpathOrResolve(slowRoot)),
      });
      // Only that watch failed: the backend (and so the worker process) is untouched.
      expect(backend.failureSignal.aborted).toBe(false);
      // The slow native call has not returned, so the next start waits for it.
      await flushMicrotasks();
      expect(subscribe).toHaveBeenCalledOnce();

      slowSubscription.resolve({ unsubscribe: slowUnsubscribe });
      await expect(nextReady).resolves.toEqual(ok(undefined));
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(subscribe.mock.calls[1]?.[0]).toBe(realpathOrResolve(nextRoot));

      const changed = path.join(realpathOrResolve(nextRoot), 'changed.txt');
      nextCallback?.(null, [{ type: 'create', path: changed }]);
      expect(nextEvents).toEqual([{ kind: 'create', path: changed }]);
      expect(backend.failureSignal.aborted).toBe(false);

      // The next watch of the slow root takes over its late result instead of crawling again.
      const again = service.watch(slowRoot, () => {});
      await expect(again.ready()).resolves.toEqual(ok(undefined));
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(slowUnsubscribe).not.toHaveBeenCalled();

      await slow.release();
      await next.release();
      await again.release();
      expect(nextUnsubscribe).toHaveBeenCalledOnce();
      expect(slowUnsubscribe).toHaveBeenCalledOnce();
    } finally {
      slowSubscription.resolve({ unsubscribe: slowUnsubscribe });
      statNow.mockRestore();
      await service.dispose();
    }
  });

  it('watches a root slower than the start timeout with one native start', async () => {
    const clock = createManualClock();
    const statNow = immediateStat();
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-native-12s-'));
    const unsubscribe = vi.fn(async () => {});
    let deliver: Parameters<ParcelSubscribeFn>[1] | undefined;
    // A native start (Parcel's crawl) that takes 12 s.
    const subscribe = vi.fn<ParcelSubscribeFn>((_root, callback) => {
      deliver = callback;
      return clock.sleep(12_000).then(() => ({ unsubscribe }));
    });
    const service = createWatchService({ backend: nativeWatchBackend({ subscribe, clock }) });
    const events: WatchEvent[] = [];
    let attempts = 0;
    let watched = false;
    let stop = false;

    // A consumer that retries a failed watch every 5 s.
    const consumer = (async () => {
      while (!stop) {
        attempts += 1;
        const handle = service.watch(root, (batch) => events.push(...batch));
        if ((await handle.ready()).success) {
          watched = true;
          return handle;
        }
        await handle.release();
        await clock.sleep(5_000);
      }
      return undefined;
    })();

    try {
      for (let elapsed = 0; elapsed < 5 * 60_000; elapsed += 1_000) {
        await clock.advanceBy(1_000);
        await flushMicrotasks();
      }
      stop = true;
      expect(subscribe).toHaveBeenCalledOnce();
      expect(watched).toBe(true);
      expect(attempts).toBe(2);

      const changed = path.join(realpathOrResolve(root), 'changed.txt');
      deliver?.(null, [{ type: 'create', path: changed }]);
      expect(events).toEqual([{ kind: 'create', path: changed }]);
      await (await consumer)?.release();
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally {
      stop = true;
      statNow.mockRestore();
      await service.dispose();
    }
  });

  it('drops a kept start that reports an error or loses its root, so the next watch starts fresh', async () => {
    const clock = createManualClock();
    const statNow = immediateStat();
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-native-kept-dead-'));
    try {
      for (const breakIt of [
        (callback: Parameters<ParcelSubscribeFn>[1]) => callback(new Error('watcher error'), []),
        (callback: Parameters<ParcelSubscribeFn>[1]) =>
          callback(null, [{ type: 'delete', path: realpathOrResolve(root) }]),
      ]) {
        const slow = deferred<parcelWatcher.AsyncSubscription>();
        const unsubscribe = vi.fn(async () => {});
        let callback: Parameters<ParcelSubscribeFn>[1] = () => {};
        const subscribe = vi
          .fn<ParcelSubscribeFn>()
          .mockImplementationOnce((_root, cb) => {
            callback = cb;
            return slow.promise;
          })
          .mockResolvedValueOnce({ unsubscribe: vi.fn(async () => {}) });
        const backend = nativeWatchBackend({ subscribe, clock });
        const local = createWatchService({ backend });
        const first = local.watch(root, () => {});
        const firstReady = first.ready();
        await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
        await clock.advanceBy(NATIVE_START_TIMEOUT_MS);
        await expect(firstReady).resolves.toMatchObject({ success: false });
        slow.resolve({ unsubscribe });
        await flushMicrotasks();

        breakIt(callback);
        expect(unsubscribe).toHaveBeenCalledOnce();
        const next = local.watch(root, () => {});
        await expect(next.ready()).resolves.toEqual(ok(undefined));
        expect(subscribe).toHaveBeenCalledTimes(2);
        await first.release();
        await next.release();
        await local.dispose();
      }
    } finally {
      statNow.mockRestore();
    }
  });

  it('unsubscribes kept and in-flight starts on dispose, with no hang limit after it', async () => {
    const clock = createManualClock();
    const statNow = immediateStat();
    const keptRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-dispose-kept-'));
    const runningRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-dispose-running-'));
    const keptUnsubscribe = vi.fn(async () => {});
    const runningUnsubscribe = vi.fn(async () => {});
    const keptStart = deferred<parcelWatcher.AsyncSubscription>();
    const runningStart = deferred<parcelWatcher.AsyncSubscription>();
    const subscribe = vi
      .fn<ParcelSubscribeFn>()
      .mockReturnValueOnce(keptStart.promise)
      .mockReturnValueOnce(runningStart.promise);
    const backend = nativeWatchBackend({ subscribe, clock });
    const service = createWatchService({ backend });
    try {
      // Times out, then returns with nobody asking: kept.
      const kept = service.watch(keptRoot, () => {});
      const keptReady = kept.ready();
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
      await clock.advanceBy(NATIVE_START_TIMEOUT_MS);
      await expect(keptReady).resolves.toMatchObject({ success: false });
      keptStart.resolve({ unsubscribe: keptUnsubscribe });
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));
      // Still running when the service is disposed.
      const running = service.watch(runningRoot, () => {});
      void running.ready();
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));

      await service.dispose();
      expect(keptUnsubscribe).toHaveBeenCalledOnce();
      expect(runningUnsubscribe).not.toHaveBeenCalled();
      // The start that has not returned no longer counts towards the hang limit.
      await clock.advanceBy(NATIVE_HANG_MS);
      expect(backend.failureSignal.aborted).toBe(false);
      runningStart.resolve({ unsubscribe: runningUnsubscribe });
      await flushMicrotasks();
      expect(runningUnsubscribe).toHaveBeenCalledOnce();

      await clock.advanceBy(NATIVE_HANG_MS + UNCLAIMED_START_TTL_MS);
      expect(backend.failureSignal.aborted).toBe(false);
      expect(keptUnsubscribe).toHaveBeenCalledOnce();
    } finally {
      keptStart.resolve({ unsubscribe: keptUnsubscribe });
      runningStart.resolve({ unsubscribe: runningUnsubscribe });
      statNow.mockRestore();
    }
  });

  it('fails a replacement subscription that misses the start timeout without poisoning', async () => {
    const clock = createManualClock();
    const statNow = immediateStat();
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-native-slow-replacement-'));
    const replacement = deferred<parcelWatcher.AsyncSubscription>();
    const firstUnsubscribe = vi.fn(async () => {});
    const replacementUnsubscribe = vi.fn(async () => {});
    const onError = vi.fn();
    let firstCallback: Parameters<ParcelSubscribeFn>[1] | undefined;
    const subscribe = vi
      .fn<ParcelSubscribeFn>()
      .mockImplementationOnce((_root, callback) => {
        firstCallback = callback;
        return Promise.resolve({ unsubscribe: firstUnsubscribe });
      })
      .mockReturnValueOnce(replacement.promise);
    const backend = nativeWatchBackend({ subscribe, clock, onError });
    const service = createWatchService({ backend });

    try {
      const handle = service.watch(root, () => {});
      await expect(handle.ready()).resolves.toEqual(ok(undefined));

      firstCallback?.(new Error('native watcher failed'), []);
      await clock.advanceBy(250);
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
      expect(firstUnsubscribe).toHaveBeenCalledOnce();

      await clock.advanceBy(NATIVE_START_TIMEOUT_MS);
      await vi.waitFor(() =>
        expect(onError).toHaveBeenCalledWith(
          `resubscribe ${realpathOrResolve(root)}`,
          expect.objectContaining({ name: 'NativeWatchStartupTimeoutError' })
        )
      );
      expect(backend.failureSignal.aborted).toBe(false);

      // The retry after its 500 ms backoff takes over the slow call instead of starting another.
      replacement.resolve({ unsubscribe: replacementUnsubscribe });
      await clock.advanceBy(500);
      await flushMicrotasks();
      expect(subscribe).toHaveBeenCalledTimes(2);
      // The native failure and the timed-out replacement; the takeover adds no error.
      expect(onError).toHaveBeenCalledTimes(2);
      expect(backend.failureSignal.aborted).toBe(false);
      await handle.release();
      expect(replacementUnsubscribe).toHaveBeenCalledOnce();
    } finally {
      replacement.resolve({ unsubscribe: replacementUnsubscribe });
      statNow.mockRestore();
      await service.dispose();
    }
  });

  it('cancels a queued native subscription when its final lease is released', async () => {
    const firstRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-cancel-first-'));
    const secondRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-cancel-second-'));
    const firstSubscription = deferred<parcelWatcher.AsyncSubscription>();
    const firstUnsubscribe = vi.fn(async () => {});
    const subscribe = vi.fn().mockReturnValueOnce(firstSubscription.promise);
    const service = createWatchService({
      backend: nativeWatchBackend({ subscribe }),
    });

    try {
      const first = service.watch(firstRoot, () => {});
      const second = service.watch(secondRoot, () => {});
      const secondReady = second.ready();
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());

      await second.release();
      const secondResult = await secondReady;
      expect(secondResult.success).toBe(false);

      firstSubscription.resolve({ unsubscribe: firstUnsubscribe });
      await expect(first.ready()).resolves.toEqual(ok(undefined));
      await new Promise((resolve) => setImmediate(resolve));
      expect(subscribe).toHaveBeenCalledOnce();

      await first.release();
      expect(firstUnsubscribe).toHaveBeenCalledOnce();
    } finally {
      await service.dispose();
    }
  });

  it('survives native unsubscribe failure and accepts a later root', async () => {
    const firstRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-release-first-'));
    const secondRoot = await mkdtemp(path.join(tmpdir(), 'emdash-native-release-second-'));
    const failure = new Error('Unable to remove watcher');
    const firstUnsubscribe = vi.fn().mockRejectedValue(failure);
    const secondUnsubscribe = vi.fn(async () => {});
    const subscribe = vi
      .fn()
      .mockResolvedValueOnce({ unsubscribe: firstUnsubscribe })
      .mockResolvedValueOnce({ unsubscribe: secondUnsubscribe });
    const onError = vi.fn();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const service = createWatchService({
      backend: nativeWatchBackend({ subscribe, onError }),
    });

    try {
      const first = service.watch(firstRoot, () => {});
      await expect(first.ready()).resolves.toEqual(ok(undefined));
      await first.release();
      await new Promise((resolve) => setImmediate(resolve));

      expect(onError).toHaveBeenCalledWith(`unsubscribe ${realpathOrResolve(firstRoot)}`, failure);
      expect(unhandled).not.toHaveBeenCalled();

      const second = service.watch(secondRoot, () => {});
      await expect(second.ready()).resolves.toEqual(ok(undefined));
      await second.release();
      expect(secondUnsubscribe).toHaveBeenCalledOnce();
    } finally {
      process.off('unhandledRejection', unhandled);
      await service.dispose();
    }
  });

  it('releases every native subscription after repeated many-root churn', async () => {
    const parent = await mkdtemp(path.join(tmpdir(), 'emdash-native-churn-'));
    const roots = Array.from({ length: 8 }, (_, index) => path.join(parent, `root-${index}`));
    await Promise.all(roots.map((root) => mkdir(root)));
    const service = createNativeWatchService();

    try {
      for (let cycle = 0; cycle < 4; cycle += 1) {
        const handles = roots.map((root) => service.watch(root, () => {}));
        await expect(Promise.all(handles.map((handle) => handle.ready()))).resolves.toEqual(
          roots.map(() => ok(undefined))
        );
        await Promise.all(handles.map((handle) => handle.release()));
      }

      const events: WatchEvent[] = [];
      const final = service.watch(roots[0]!, (batch) => events.push(...batch));
      await expect(final.ready()).resolves.toEqual(ok(undefined));
      await writeFile(path.join(roots[0]!, 'after-churn.txt'), 'still alive\n', 'utf8');
      await eventually(() =>
        events.some((event) => path.basename(event.path) === 'after-churn.txt') ? true : undefined
      );
      await final.release();
    } finally {
      await service.dispose();
      await rm(parent, { recursive: true, force: true });
    }
  }, 15_000);

  it('disposes active handles by releasing their shared native subscription', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-shared-watch-dispose-'));
    const watch = createNativeWatchService();
    const handle = watch.watch(root, () => {});

    await expect(handle.ready()).resolves.toEqual(ok(undefined));
    await expect(watch.dispose()).resolves.toBeUndefined();
    await expect(handle.release()).resolves.toBeUndefined();
  });
});

class FakeWatchBackend implements WatchBackend {
  subscribeCount = 0;
  private readonly sinks = new Map<string, WatchSink>();

  get activeCount(): number {
    return this.sinks.size;
  }

  async subscribe(key: WatchKey, sink: WatchSink, scope: Scope): Promise<void> {
    this.subscribeCount += 1;
    const keyId = keyOf(key);
    this.sinks.set(keyId, sink);
    scope.add(() => {
      this.sinks.delete(keyId);
    });
  }

  emit(key: WatchKey, events: WatchEvent[]): void {
    this.sinks.get(keyOf(key))?.events(events);
  }

  resync(key: WatchKey): void {
    this.sinks.get(keyOf(key))?.resync();
  }
}

class DeferredWatchBackend implements WatchBackend {
  readonly attempts: Array<{
    ready: ReturnType<typeof deferred>;
    disposed: boolean;
  }> = [];

  async subscribe(_key: WatchKey, _sink: WatchSink, scope: Scope): Promise<void> {
    const attempt = { ready: deferred(), disposed: false };
    this.attempts.push(attempt);
    scope.add(() => {
      attempt.disposed = true;
    });
    await attempt.ready.promise;
  }
}

function createNativeWatchService() {
  return createWatchService({ backend: nativeWatchBackend() });
}

function keyOf(key: WatchKey): string {
  return JSON.stringify({
    root: realpathOrResolve(key.root),
    ignore: [...key.ignore].sort(),
    backend: key.backend,
  });
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error?: unknown): void;
} {
  let resolve: (value: T) => void = () => {};
  let reject: (error?: unknown) => void = () => {};
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
