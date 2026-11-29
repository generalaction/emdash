import { log as ambientLog, type Logger } from '@emdash/shared/logger';
import {
  retrySchedule,
  systemClock,
  type Clock,
  type RetrySchedule,
} from '@emdash/shared/scheduling';
import type { LiveCursor, LiveSnapshot, LiveUpdate } from '../api/channel';
import type { WireInstrumentation, WireResyncReason } from '../api/instrumentation';
import { WireError } from '../api/protocol';

export type LiveFollowerApplyResult =
  | { ok: true }
  | { ok: false; reason: WireResyncReason; details?: Record<string, unknown> };

export interface LiveMaterializer<T> {
  seed(snapshot: LiveSnapshot<T>): void;
  apply(update: LiveUpdate): LiveFollowerApplyResult;
}

export type LiveResyncFailureContext = {
  error: unknown;
  /** Consecutive failed resync attempts in the current stale episode, 1-based. */
  attempt: number;
  topic: string | undefined;
  label: string;
};

export type LiveResyncFailureDecision = { kind: 'retry'; delayMs: number } | { kind: 'give-up' };

/**
 * Decides what a follower does when a resync snapshot refetch fails. Every
 * follower must be constructed with one; wire ships `resyncRetry` and
 * `resyncMarkStale` so callers pick a policy rather than hand-roll one.
 */
export type LiveResyncFailurePolicy = (
  context: LiveResyncFailureContext
) => LiveResyncFailureDecision;

const DEFAULT_RESYNC_RETRY_DELAYS_MS = [250, 1_000, 2_500, 5_000];

/**
 * Updates held while a resync refetch is in flight, replayed on top of the new snapshot. Past
 * this many the follower stops holding them and refetches once more after the current seed.
 */
const MAX_UPDATES_HELD_DURING_RESYNC = 1_000;

/**
 * Retry the snapshot refetch on a bounded backoff until it succeeds or the
 * follower is disposed. The default schedule repeats its last delay forever.
 */
export function resyncRetry(options: { schedule?: RetrySchedule } = {}): LiveResyncFailurePolicy {
  const schedule =
    options.schedule ??
    retrySchedule({ delaysMs: DEFAULT_RESYNC_RETRY_DELAYS_MS, repeatLast: true });
  return ({ attempt }) => {
    const delayMs = schedule.delayFor(attempt - 1);
    if (delayMs === undefined) return { kind: 'give-up' };
    return { kind: 'retry', delayMs };
  };
}

/**
 * Give up after a failed resync. The follower stays observably stale; the next
 * update or reattach triggers a fresh resync episode.
 */
export function resyncMarkStale(): LiveResyncFailurePolicy {
  return () => ({ kind: 'give-up' });
}

type LiveFollowerOptions = {
  instrumentation?: WireInstrumentation;
  logger?: Logger;
  clock?: Clock;
  topic?: string;
  label: string;
  onResyncFailed: LiveResyncFailurePolicy;
  onSeeded?: () => void;
  onApplied?: (update: LiveUpdate) => void;
};

type RefreshWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
};

export class LiveFollower<T> {
  private generation = -1;
  private sequence = -1;
  private needsResync = false;
  private resyncAttempt = 0;
  /** A resync loop is running. Set and cleared synchronously, never from a later microtask. */
  private running = false;
  /**
   * Updates are held, not applied, because a resync episode will reseed before it ends: from the
   * loop's start until its final drain, and while a resync waits for a reconnect. Cleared in the
   * same synchronous step as the final drain, so no update can be held with nothing left to
   * replay it.
   */
  private holding = false;
  private waiters: RefreshWaiter[] = [];
  private heldDuringResync: LiveUpdate[] = [];
  private disposed = false;
  private readonly disposeController = new AbortController();
  private readonly clock: Clock;

  constructor(
    private readonly refetchSnapshot: () => Promise<LiveSnapshot<T>>,
    private readonly materializer: LiveMaterializer<T>,
    private readonly options: LiveFollowerOptions
  ) {
    this.clock = options.clock ?? systemClock;
  }

  get cursor(): LiveCursor | undefined {
    if (this.generation < 0) return undefined;
    return {
      generation: this.generation,
      sequence: this.sequence,
    };
  }

  isReady(): boolean {
    return this.generation >= 0;
  }

  /** True while a resync is needed or in flight, including after a give-up. */
  get stale(): boolean {
    return this.needsResync || this.running;
  }

  seed(snapshot: LiveSnapshot<T>): void {
    this.materializer.seed(snapshot);
    this.generation = snapshot.generation;
    this.sequence = snapshot.sequence;
    this.options.onSeeded?.();
  }

  applyUpdate(update: LiveUpdate): void {
    if (this.disposed) return;
    // While a resync episode is open the local cursor is about to be replaced, so judging the
    // update against it would only schedule another refetch. Hold it and replay it against
    // the new snapshot instead; on a busy source a refetch window always catches an update,
    // and re-running the loop for each one would never settle.
    if (this.holding) {
      this.holdDuringResync(update);
      return;
    }
    this.applyNow(update);
  }

  private holdDuringResync(update: LiveUpdate): void {
    if (this.heldDuringResync.length >= MAX_UPDATES_HELD_DURING_RESYNC) {
      this.heldDuringResync = [];
      this.triggerResync('sequence-gap', { reason: 'resync-hold-overflow' });
      return;
    }
    this.heldDuringResync.push(update);
  }

  /**
   * Replays held updates on a fresh seed, in arrival order, until none remain. The episode is still
   * open while this drains, so an update delivered re-entrantly (from an `onApplied` or change
   * callback) is held on the same queue and drained here too. A gap or generation change stops
   * the drain; the remaining updates stay held for the next seed.
   */
  private drainHeldUpdates(): void {
    while (this.heldDuringResync.length > 0 && !this.needsResync && !this.disposed) {
      const update = this.heldDuringResync.shift() as LiveUpdate;
      // Already folded into the snapshot.
      if (update.generation === this.generation && update.sequence <= this.sequence) continue;
      this.applyNow(update);
    }
  }

  private applyNow(update: LiveUpdate): void {
    if (!this.isReady()) {
      this.triggerResync('sequence-gap', { reason: 'update-before-seed' });
      return;
    }

    if (update.generation !== this.generation) {
      this.triggerResync('generation', {
        local: this.generation,
        incoming: update.generation,
      });
      return;
    }

    if (update.baseSequence !== this.sequence) {
      this.triggerResync('sequence-gap', {
        expected: this.sequence,
        got: update.baseSequence,
      });
      return;
    }

    const applied = this.materializer.apply(update);
    if (!applied.ok) {
      this.triggerResync(applied.reason, applied.details ?? {});
      return;
    }

    this.sequence = update.sequence;
    this.options.onApplied?.(update);
  }

  /**
   * Forces a resync and resolves only once the follower is fresh: concurrent
   * calls coalesce onto the in-flight resync, and updates arriving mid-flight
   * are replayed on the new snapshot, re-running the loop before resolution
   * only when one leaves a gap or changes generation. Rejects when the failure
   * policy gives up or the follower is disposed.
   */
  refresh(): Promise<void> {
    if (this.disposed) return Promise.reject(this.disposedError());
    const promise = new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
    // Joining an in-flight resync is enough to become fresh; only start a new
    // refetch when no loop is running.
    if (!this.running) this.needsResync = true;
    this.kick();
    return promise;
  }

  /**
   * Marks the follower stale and starts the resync loop without exposing a
   * promise. Failures flow through the resync failure policy, so no caller
   * can leak an unhandled rejection from this path.
   */
  invalidate(): void {
    if (this.disposed) return;
    this.needsResync = true;
    this.kick();
  }

  /** Cancels any resync retry loop and rejects pending refresh promises. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.holding = false;
    this.heldDuringResync = [];
    this.disposeController.abort(this.disposedError());
    this.settleWaiters((waiter) => waiter.reject(this.disposedError()));
  }

  protected triggerResync(reason: WireResyncReason, details: Record<string, unknown> = {}): void {
    const event = { topic: this.options.topic, reason, details };
    this.options.instrumentation?.resync?.(event);
    (this.options.logger ?? ambientLog).warn(`wire ${this.options.label} resyncing`, event);
    this.invalidate();
  }

  private kick(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    this.holding = true;
    void this.runResyncLoop().catch((error: unknown) => {
      // Only a throwing policy or callback gets here; end the episode rather than wedge it.
      this.endEpisode();
      this.heldDuringResync = [];
      this.settleWaiters((waiter) => waiter.reject(toError(error)));
    });
  }

  /** Ends the resync episode: updates apply directly again. Synchronous by design. */
  private endEpisode(): void {
    this.running = false;
    this.holding = false;
  }

  private async runResyncLoop(): Promise<void> {
    // Fresh only once no resync is needed and no held update is left unapplied.
    while ((this.needsResync || this.heldDuringResync.length > 0) && !this.disposed) {
      this.needsResync = false;
      try {
        const snapshot = await this.refetchSnapshot();
        if (this.disposed) return this.endEpisode();
        this.seed(snapshot);
        this.drainHeldUpdates();
        this.resyncAttempt = 0;
      } catch (error) {
        if (this.disposed) return this.endEpisode();
        this.needsResync = true;
        this.resyncAttempt += 1;
        const failure: LiveResyncFailureContext = {
          error,
          attempt: this.resyncAttempt,
          topic: this.options.topic,
          label: this.options.label,
        };
        const decision = this.options.onResyncFailed(failure);
        this.options.instrumentation?.resyncFailed?.({
          topic: this.options.topic,
          error,
          attempt: this.resyncAttempt,
          willRetry: decision.kind === 'retry',
        });
        if (decision.kind === 'retry' && isDisconnected(error)) {
          // The transport is down, so a timed retry can only fail again. Stay stale with
          // waiters pending: on reconnect the connection re-attaches every topic, and the
          // replica that owns this follower invalidates it from its onReattach hook.
          (this.options.logger ?? ambientLog).debug(
            `wire ${this.options.label} resync waiting for reconnect`,
            { topic: this.options.topic, attempt: this.resyncAttempt }
          );
          this.resyncAttempt = 0;
          // The loop stops but the episode stays open: updates keep being held, in order, for
          // the resync the reattach starts.
          this.running = false;
          return;
        }
        (this.options.logger ?? ambientLog).warn(`wire ${this.options.label} resync failed`, {
          topic: this.options.topic,
          attempt: this.resyncAttempt,
          willRetry: decision.kind === 'retry',
          error,
        });
        if (decision.kind === 'give-up') {
          this.resyncAttempt = 0;
          // Stale until the next trigger, whose resync starts from a fresh snapshot.
          this.endEpisode();
          this.heldDuringResync = [];
          this.settleWaiters((waiter) => waiter.reject(toError(error)));
          return;
        }
        try {
          await this.clock.sleep(decision.delayMs, {
            signal: this.disposeController.signal,
            unref: true,
          });
        } catch {
          // Disposed while waiting to retry; dispose already settled waiters.
          return this.endEpisode();
        }
      }
    }
    // Fresh: the last drain left nothing held. End the episode in this same synchronous step,
    // before any waiter resumes, so an update produced by a resumed caller applies directly.
    this.endEpisode();
    if (!this.disposed) this.settleWaiters((waiter) => waiter.resolve());
  }

  private settleWaiters(settle: (waiter: RefreshWaiter) => void): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) settle(waiter);
  }

  private disposedError(): Error {
    return new Error(`Wire ${this.options.label} follower disposed`);
  }
}

function isDisconnected(error: unknown): boolean {
  return error instanceof WireError && error.code === 'DISCONNECTED';
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new Error(String(value));
}
