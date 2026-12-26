import { createScope, type Scope } from '@emdash/shared/concurrency';
import {
  createDebounced,
  systemClock,
  type Clock,
  type TimerHandle,
} from '@emdash/shared/scheduling';
import {
  makeObservable,
  observable,
  onBecomeObserved,
  onBecomeUnobserved,
  runInAction,
} from 'mobx';

export type ResourceStrategy =
  | { kind: 'demand' }
  | {
      kind: 'poll';
      intervalMs: number;
      /** Pause the interval while document.hidden */
      pauseWhenHidden?: boolean;
      /**
       * Only run the interval while `data` has at least one MobX observer.
       * The initial load still runs when the first observer attaches.
       */
      demandGated: true;
    }
  | {
      kind: 'event';
      /** Subscribe to an event source; return an unsubscribe function. */
      subscribe: (handler: () => void) => () => void;
      /** Reload when an event fires, with optional debounce. */
      onEvent: 'reload';
      debounceMs?: number;
    };

export class Resource<T> {
  data: T | null;
  loading = false;
  error: string | undefined = undefined;
  lastUpdatedAt = 0;

  private readonly _fetch: () => Promise<T>;
  private readonly _strategies: ResourceStrategy[];
  private readonly _clock: Clock;
  private readonly _scope: Scope;
  private _inFlight: Promise<void> | null = null;
  private _reloadQueued = false;

  constructor(
    fetch: () => Promise<T>,
    strategies: ResourceStrategy[],
    options?: {
      init?: T;
      /**
       * Track only data reference changes: in-place mutations will not notify
       * observers unless T contains its own MobX observable state.
       */
      refData?: boolean;
      /** Time seam for polling, event debounce, and lastUpdatedAt (tests inject a manual clock). */
      clock?: Clock;
    }
  ) {
    this._fetch = fetch;
    this._strategies = strategies;
    this._clock = options?.clock ?? systemClock;
    this._scope = createScope({ label: 'resource', clock: this._clock });
    this.data = options?.init ?? null;

    makeObservable(this, {
      data: options?.refData ? observable.ref : observable,
      loading: observable,
      error: observable,
      lastUpdatedAt: observable,
    });

    // Wire demand and poll strategies in the constructor so
    // onBecomeObserved fires even before start() is called.
    for (const strategy of this._strategies) {
      if (strategy.kind === 'demand') {
        onBecomeObserved(this, 'data', () => {
          void this.load();
        });
      } else if (strategy.kind === 'poll') {
        this._wireDemandGatedPoll(strategy);
      }
    }
  }

  /** Fetch data, deduplicating concurrent calls. */
  async load(): Promise<void> {
    if (this._inFlight) return this._inFlight;

    runInAction(() => {
      this.loading = true;
    });

    this._inFlight = this._fetch()
      .then((data) => {
        runInAction(() => {
          this.data = data;
          this.loading = this._reloadQueued;
          this.error = undefined;
          this.lastUpdatedAt = this._clock.now();
        });
      })
      .catch((e: unknown) => {
        runInAction(() => {
          this.error = e instanceof Error ? e.message : String(e);
          this.loading = this._reloadQueued;
        });
      })
      .finally(() => {
        this._inFlight = null;
        if (this._reloadQueued) {
          this._reloadQueued = false;
          void this.load();
        }
      });

    return this._inFlight;
  }

  /** Schedule a fresh load (fire-and-forget). No-op after dispose(). */
  invalidate(): void {
    if (this._scope.disposed) return;
    if (this._inFlight) {
      this._reloadQueued = true;
      return;
    }
    void this.load();
  }

  /**
   * Directly replace data without going through the fetch function.
   * Useful for stores that manage incremental data structures (e.g. FilesStore)
   * where the caller handles the update and needs to signal MobX observers.
   */
  setValue(data: T): void {
    runInAction(() => {
      this.data = data;
      this.lastUpdatedAt = this._clock.now();
    });
  }

  /**
   * Activate event strategies; demand and poll are wired in the constructor.
   * Call this from the owning store's start() / activate() method.
   * Also triggers an initial load for each event strategy.
   */
  start(): void {
    for (const strategy of this._strategies) {
      if (strategy.kind === 'event') {
        this._startEvent(strategy);
        void this.load();
      }
    }
  }

  /** Stop all timers and unsubscribe all listeners. Idempotent. */
  dispose(): void {
    this._reloadQueued = false;
    void this._scope.dispose();
  }

  /**
   * Clock has no setInterval; emulate a repeating tick by re-arming a
   * one-shot schedule after each fire. Returns a stop function.
   */
  private _scheduleRepeating(intervalMs: number, tick: () => void): () => void {
    let handle: TimerHandle | null = null;
    const arm = (): void => {
      handle = this._clock.schedule(intervalMs, () => {
        tick();
        arm();
      });
    };
    arm();
    return () => {
      void handle?.dispose();
      handle = null;
    };
  }

  private _wireDemandGatedPoll(strategy: Extract<ResourceStrategy, { kind: 'poll' }>): void {
    let stopTimer: (() => void) | null = null;
    let visibilityHandler: (() => void) | null = null;

    const startTimer = () => {
      if (stopTimer || this._scope.disposed) return;
      stopTimer = this._scheduleRepeating(strategy.intervalMs, () => void this.load());
    };

    const stop = () => {
      stopTimer?.();
      stopTimer = null;
    };

    const removeVisibilityHandler = () => {
      if (visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler);
        visibilityHandler = null;
      }
    };

    onBecomeObserved(this, 'data', () => {
      void this.load();

      if (strategy.pauseWhenHidden) {
        if (!document.hidden) startTimer();
        visibilityHandler = () => {
          if (document.hidden) stop();
          else startTimer();
        };
        document.addEventListener('visibilitychange', visibilityHandler);
      } else {
        startTimer();
      }
    });

    onBecomeUnobserved(this, 'data', () => {
      stop();
      removeVisibilityHandler();
    });

    this._scope.add(() => {
      stop();
      removeVisibilityHandler();
    });
  }

  private _startEvent(strategy: Extract<ResourceStrategy, { kind: 'event' }>): void {
    const debouncedReload = strategy.debounceMs
      ? createDebounced<void>(() => this.invalidate(), {
          delayMs: strategy.debounceMs,
          clock: this._clock,
        })
      : null;

    const handler = () => {
      // Scope cleanup crosses microtask boundaries, so the subscription can
      // still deliver events synchronously after dispose(); `disposed` flips
      // synchronously, making this guard close that window.
      if (this._scope.disposed) return;
      if (debouncedReload) {
        debouncedReload.call();
      } else {
        this.invalidate();
      }
    };

    const unsubscribe = strategy.subscribe(handler);

    this._scope.add(() => {
      unsubscribe();
      debouncedReload?.cancel();
    });
  }
}
