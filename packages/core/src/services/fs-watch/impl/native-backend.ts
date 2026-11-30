import { createConcurrencyLimiter, type Scope } from '@emdash/shared/concurrency';
import {
  abortReason,
  runWithTimeout,
  systemClock,
  TimeoutError,
  type Clock,
  type TimerHandle,
} from '@emdash/shared/scheduling';
import parcelWatcher from '@parcel/watcher';
import type { WatchBackendPreference } from '#services/fs-watch/api';
import type { WatchBackend, WatchKey, WatchOnError } from './backend';
import { NativeWatch, type ParcelSubscribeFn } from './native-watch';
import { parcelIgnore } from './parcel-ignore';

/**
 * A native start (on Linux, Parcel crawls the whole root before it returns) that takes longer than
 * this fails that watch only. Its consumers get the error; every other root keeps its watcher.
 */
const NATIVE_START_TIMEOUT_MS = 10_000;

/**
 * Parcel exposes neither cancellation nor a failure signal for a subscribe call that never
 * settles, and it holds its backend lock for the whole call, which stops event delivery for every
 * root on that backend. A call still unsettled after this long is treated as hung: the backend is
 * poisoned and the worker replaced. Legitimate starts measured at most 12 s on a 1M-file tree, so
 * this only fires when the native call is stuck, and it bounds how long a stuck call can stop
 * every other root's events.
 */
const NATIVE_HANG_TIMEOUT_MS = 5 * 60_000;

/** How long a start whose caller gave up is kept for the next request for the same root. */
const UNCLAIMED_START_TTL_MS = 60_000;

export type NativeWatchBackendOptions = {
  onError?: WatchOnError;
  subscribe?: ParcelSubscribeFn;
  /** Platform whose operating-system watcher serves the `'os'` preference; defaults to the host. */
  platform?: NodeJS.Platform;
  clock?: Clock;
};

export type NativeWatchBackend = WatchBackend & {
  readonly failureSignal: AbortSignal;
};

class NativeWatchStartupTimeoutError extends Error {
  constructor(root: string, timeoutMs: number) {
    super(`Native watcher startup timed out for ${root} after ${timeoutMs}ms`);
    this.name = 'NativeWatchStartupTimeoutError';
  }
}

class NativeWatchStartupCancelledError extends Error {
  constructor(root: string, cause: unknown) {
    super(`Native watcher startup was cancelled for ${root}`, { cause });
    this.name = 'NativeWatchStartupCancelledError';
  }
}

class NativeWatchHungError extends Error {
  constructor(root: string, cause: TimeoutError) {
    super(`Native watcher startup for ${root} did not return within ${cause.durationMs}ms`, {
      cause,
    });
    this.name = 'NativeWatchHungError';
  }
}

export function nativeWatchBackend(options: NativeWatchBackendOptions = {}): NativeWatchBackend {
  const onError = options.onError ?? (() => {});
  const reportError = (context: string, error: unknown): void => {
    try {
      onError(context, error);
    } catch {
      // Error observers are best-effort and must not turn cleanup into an unhandled rejection.
    }
  };
  const subscribe = options.subscribe ?? parcelWatcher.subscribe;
  const platform = options.platform ?? process.platform;
  const clock = options.clock ?? systemClock;
  const startLimiter = createConcurrencyLimiter(1);
  const failureController = new AbortController();
  let poisoned: Error | undefined;

  const poison = (error: Error): Error => {
    if (poisoned) return poisoned;
    poisoned = error;
    failureController.abort(error);
    return error;
  };

  /** A native start, with the callback its events currently go to. */
  type NativeStart = {
    pending: Promise<parcelWatcher.AsyncSubscription>;
    deliver: parcelWatcher.SubscribeCallback;
    expiry?: TimerHandle;
  };
  // Starts whose callers gave up (timed out or cancelled), by watch key. The next request for the
  // same key uses one instead of queueing another crawl; one nobody claims is dropped after a while.
  const unclaimed = new Map<string, NativeStart>();
  const park = (id: string, root: string, start: NativeStart): void => {
    start.deliver = () => {};
    unclaimed.set(id, start);
    start.pending.then(
      (subscription) => {
        if (unclaimed.get(id) !== start) return;
        const drop = (): void => {
          if (unclaimed.get(id) !== start) return;
          unclaimed.delete(id);
          subscription.unsubscribe().catch((error) => reportError(`unsubscribe ${root}`, error));
        };
        start.expiry = clock.schedule(UNCLAIMED_START_TTL_MS, drop, { unref: true });
      },
      () => {
        if (unclaimed.get(id) === start) unclaimed.delete(id);
      }
    );
  };

  /**
   * Runs one native subscribe in the start queue, or takes over an unclaimed start for the same
   * key. The returned promise settles when the call returns, its scope is cancelled, or it misses
   * the start timeout. The queue slot is held until the native call has actually returned (it
   * cannot be cancelled, and Parcel holds its backend lock meanwhile), so the next start's
   * timeout measures only its own work.
   */
  const startNativeSubscription = (
    key: WatchKey,
    scope: Scope,
    ...[dir, callback, nativeOptions]: Parameters<ParcelSubscribeFn>
  ): Promise<parcelWatcher.AsyncSubscription> =>
    new Promise((resolve, reject) => {
      const id = JSON.stringify(key);
      let settled = false;
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const follow = (start: NativeStart): (() => void) => {
        start.deliver = callback;
        const abandon = (error: unknown): void => {
          if (settled) return;
          fail(error);
          park(id, key.root, start);
        };
        const startTimer = clock.schedule(
          NATIVE_START_TIMEOUT_MS,
          () => abandon(new NativeWatchStartupTimeoutError(key.root, NATIVE_START_TIMEOUT_MS)),
          { unref: true }
        );
        const onAbort = (): void =>
          abandon(new NativeWatchStartupCancelledError(key.root, abortReason(scope.signal)));
        scope.signal.addEventListener('abort', onAbort, { once: true });
        start.pending.then((subscription) => {
          if (settled) return;
          settled = true;
          resolve(subscription);
        }, fail);
        return () => {
          startTimer.dispose();
          scope.signal.removeEventListener('abort', onAbort);
        };
      };
      const claimed = unclaimed.get(id);
      if (claimed) {
        unclaimed.delete(id);
        claimed.expiry?.dispose();
        const cleanup = follow(claimed);
        void claimed.pending.then(cleanup, cleanup);
        return;
      }
      startLimiter
        .run(scope.signal, async () => {
          if (poisoned) throw poisoned;
          if (scope.signal.aborted) {
            throw abortReason(scope.signal, 'Native watcher startup cancelled');
          }
          const start: NativeStart = {
            deliver: callback,
            pending: subscribe(dir, (error, events) => start.deliver(error, events), nativeOptions),
          };
          const cleanup = follow(start);
          try {
            await runWithTimeout(
              () =>
                start.pending.then(
                  () => {},
                  () => {}
                ),
              { timeoutMs: NATIVE_HANG_TIMEOUT_MS, clock }
            );
          } catch (error) {
            if (error instanceof TimeoutError)
              throw poison(new NativeWatchHungError(key.root, error));
            throw error;
          } finally {
            cleanup();
          }
        })
        .catch(fail);
    });

  return {
    failureSignal: failureController.signal,
    async subscribe(key, sink, scope) {
      if (poisoned) throw poisoned;
      const native = new NativeWatch(
        key.root,
        parcelOptions(key, platform),
        sink.events,
        sink.resync,
        reportError,
        (...args) => startNativeSubscription(key, scope, ...args),
        clock
      );
      let ready = false;
      scope.add(() => {
        const disposal = native
          .dispose()
          .catch((error) => reportError(`dispose watch ${key.root}`, error));
        if (ready) return disposal;
        // Parcel startup cannot be cancelled. A late native result is kept for the next request.
        void disposal;
      });
      await native.ready();
      ready = true;
    },
  };
}

function parcelOptions(key: WatchKey, platform: NodeJS.Platform): parcelWatcher.Options {
  const backend = parcelBackend(key.backend, platform);
  // Only Linux crawls the root at start; elsewhere the list is passed as given.
  const ignore = platform === 'linux' ? parcelIgnore(key.ignore) : key.ignore;
  return backend ? { ignore, backend } : { ignore };
}

/**
 * Names the operating system's watcher explicitly because Parcel's default prefers a reachable
 * Watchman daemon on Linux and Windows. Parcel silently falls back to that default for a backend
 * the platform build lacks, so the name must match the platform. macOS already defaults to
 * FSEvents; naming it would only start a second FSEvents backend instance.
 */
function parcelBackend(
  preference: WatchBackendPreference,
  platform: NodeJS.Platform
): parcelWatcher.BackendType | undefined {
  if (preference === 'auto') return undefined;
  switch (platform) {
    case 'linux':
      return 'inotify';
    case 'win32':
      return 'windows';
    default:
      return undefined;
  }
}
