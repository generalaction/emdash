import { abortableWait, throwIfAborted } from './abortable-wait';
import type { TimerHandle } from './timer-handle';

export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export type ScheduleOptions = {
  unref?: boolean;
};

export type SleepOptions = ScheduleOptions & {
  signal?: AbortSignal;
};

export interface Clock {
  now(): number;
  schedule(delayMs: number, callback: () => void, options?: ScheduleOptions): TimerHandle;
  sleep(delayMs: number, options?: SleepOptions): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  schedule(delayMs, callback, options = {}) {
    let active = true;
    const timer = setTimeout(() => {
      if (!active) return;
      active = false;
      callback();
    }, normalizeDelay(delayMs));
    if (options.unref) {
      (timer as unknown as { unref?: () => void }).unref?.();
    }
    return {
      get active() {
        return active;
      },
      dispose() {
        if (!active) return;
        active = false;
        clearTimeout(timer);
      },
    };
  },
  sleep(delayMs, options = {}) {
    return sleepWithClock(systemClock, delayMs, options);
  },
};

/**
 * `systemClock` with a monotonic `now()` (`performance.now()`): system clock corrections never
 * move it, so durations and deadlines measured with it hold however the wall clock is stepped. Its
 * values are not timestamps; compare them only with each other. Whether it advances while the
 * machine is asleep is platform-defined (it does not on Linux and macOS), so callers that must
 * discount sleep should exclude it explicitly. Timers are the same as `systemClock`'s.
 */
export const monotonicClock: Clock = {
  now: () => performance.now(),
  schedule: (delayMs, callback, options) => systemClock.schedule(delayMs, callback, options),
  sleep(delayMs, options = {}) {
    return sleepWithClock(monotonicClock, delayMs, options);
  },
};

export function normalizeDelay(delayMs: number): number {
  if (!Number.isFinite(delayMs)) return MAX_TIMER_DELAY_MS;
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(0, Math.floor(delayMs)));
}

export function waitWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  fallback?: string
): Promise<T> {
  return abortableWait<T>({ signal, fallback }, (settle) => {
    promise.then(settle.resolve, settle.reject);
  });
}

export function sleepWithClock(
  clock: Pick<Clock, 'schedule'>,
  delayMs: number,
  options: SleepOptions = {}
): Promise<void> {
  throwIfAborted(options.signal);
  if (delayMs <= 0) return Promise.resolve();

  return abortableWait<void>({ signal: options.signal }, (settle) => {
    const timer = clock.schedule(delayMs, () => settle.resolve(), options);
    return () => timer.dispose();
  });
}
