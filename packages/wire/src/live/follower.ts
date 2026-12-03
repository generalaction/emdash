import { log as ambientLog, type Logger } from '@emdash/shared/logger';
import {
  retrySchedule,
  systemClock,
  type Clock,
  type RetrySchedule,
  type TimerHandle,
} from '@emdash/shared/scheduling';
import type { LiveCursor, LiveSnapshot, LiveUpdate } from '../api/channel';
import type { WireInstrumentation, WireResyncReason } from '../api/instrumentation';
import { revokeReceivedCopy } from '../api/ownership';
import { isWireError, WireError } from '../api/protocol';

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
 * After a snapshot was too large to transfer, resyncs triggered by the peer (each change of a value
 * that may still be too large) start at most this often; the last one is never dropped.
 */
const TOO_LARGE_RESYNC_INTERVAL_MS = 1_000;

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
  /**
   * A resync snapshot was too large to transfer. The follower gives up at once whatever the
   * policy (retrying cannot help) and stays stale; the next trigger (the peer's gap once the
   * value fits again, a reattach, `refresh()`) starts a new episode.
   */
  onTooLarge?: (error: WireError) => void;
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
   * Updates are held, not applied, because the running resync episode will reseed before it
   * ends. Holding implies running: the loop never stops while holding (it waits on its retry
   * backoff instead), so a held update always has a loop left to replay it. Cleared in the same
   * synchronous step as the final drain, or when the episode is abandoned (give-up, dispose).
   */
  private holding = false;
  /** Aborts the loop's current retry wait, so a new trigger is honoured at once. */
  private wakeController: AbortController | undefined;
  /**
   * The current wait is a refusal backoff. Only `refresh()` (a local request) and dispose end it;
   * `invalidate()` cannot, because everything that reaches it during a backoff can come from the
   * peer: a hold-buffer overflow, a topic-gap frame, and (indistinguishably) a reattach.
   */
  private waitingOnRefusal = false;
  /** The current episode already logged that it is waiting for the transport. */
  private loggedDisconnectWait = false;
  private waiters: RefreshWaiter[] = [];
  private heldDuringResync: LiveUpdate[] = [];
  /** Updates the materializer refused in a row; any applied update resets it. */
  private refusedStreak = 0;
  /**
   * A refused update arrived outside a resync episode and was not the first in a row: the episode
   * it starts waits on the failure policy before refetching. Cleared when an update applies and
   * when a refetch starts.
   */
  private refusalBackoff: { error: unknown } | undefined;
  /** Replaying held updates is in progress (drainHeldUpdates). */
  private draining = false;
  /** A held update was refused during replay: the current attempt counts as failed. */
  private replayRefusal: { error: unknown } | undefined;
  private disposed = false;
  /** When the last resync snapshot was refused as too large; cleared by the next seed. */
  private tooLargeAt: number | undefined;
  private tooLargeTimer: TimerHandle | undefined;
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

  /**
   * Seeds from a snapshot the owner fetched. Every owner is expected to seed once after
   * attaching: updates that arrive before that are held (bounded) and replayed here, so an update
   * the snapshot already covers costs nothing. Without a seed, a full hold buffer resyncs.
   */
  seed(snapshot: LiveSnapshot<T>): void {
    if (this.running || this.heldDuringResync.length === 0) {
      this.applySeed(snapshot);
      return;
    }
    // Replay as a resync episode does, the seed's own callbacks included: an update delivered from
    // one queues behind the held ones, and a gap re-arms rather than starting a loop mid-replay.
    this.running = this.holding = true;
    let replayed = false;
    try {
      this.applySeed(snapshot);
      this.drainHeldUpdates();
      replayed = true;
    } finally {
      this.endEpisode();
      this.replayRefusal = undefined;
      if (!replayed) {
        // A callback threw: what is still held was never applied. Refetch, as a gap would.
        this.heldDuringResync = [];
        this.invalidate();
      }
    }
    if (this.needsResync) this.kick();
    else if (!this.disposed) this.settleWaiters((waiter) => waiter.resolve());
  }

  private applySeed(snapshot: LiveSnapshot<T>): void {
    this.tooLargeAt = undefined;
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
    // Before the owner's first seed the same holds: seed() replays it. Not after a resync gave
    // up, though: then the next update starts a fresh one, as documented.
    if (this.holding || (!this.isReady() && !this.running && !this.needsResync)) {
      this.holdDuringResync(update);
      return;
    }
    this.applyNow(update);
  }

  private holdDuringResync(update: LiveUpdate): void {
    if (this.heldDuringResync.length >= MAX_UPDATES_HELD_DURING_RESYNC) {
      this.heldDuringResync = [];
      const reason = this.isReady() ? 'resync-hold-overflow' : 'update-before-seed';
      this.triggerResync('sequence-gap', { reason });
      return;
    }
    // Kept for later: another reader of the same object may change it meanwhile, so nobody may
    // keep it by reference; the replay copies it (see api/ownership.ts).
    revokeReceivedCopy(update);
    this.heldDuringResync.push(update);
  }

  /**
   * Replays held updates on a fresh seed, in arrival order, until none remain. The episode is still
   * open while this drains, so an update delivered re-entrantly (from an `onApplied` or change
   * callback) is held on the same queue and drained here too. A gap, a generation change or a
   * refused update stops the drain and discards what is still held: every held update arrived
   * before the refetch that follows is requested, so that snapshot covers it. Keeping them would
   * let a peer that floods gap frames during a resync force one refetch per held frame.
   */
  private drainHeldUpdates(): void {
    this.draining = true;
    try {
      while (this.heldDuringResync.length > 0 && !this.needsResync && !this.disposed) {
        const update = this.heldDuringResync.shift() as LiveUpdate;
        // Already folded into the snapshot.
        if (update.generation === this.generation && update.sequence <= this.sequence) continue;
        this.applyNow(update);
        if (!this.needsResync) continue;
        this.heldDuringResync = [];
        // While the peer is sending updates we cannot apply (none applied since), a replay it
        // stops with a gap counts as a failed attempt too, so it cannot buy an extra refetch.
        if (this.refusedStreak > 0 && !this.replayRefusal) {
          this.replayRefusal = {
            error: new Error(`wire ${this.options.label} replay stopped by a misbehaving peer`),
          };
        }
      }
    } finally {
      this.draining = false;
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
      this.refuse(update, applied.reason, applied.details ?? {});
      return;
    }

    // An applied update ends any refusal episode; no later resync inherits its backoff.
    this.refusedStreak = 0;
    this.refusalBackoff = undefined;
    this.sequence = update.sequence;
    this.options.onApplied?.(update);
  }

  /**
   * The materializer could not apply `update` (a malformed or unappliable patch, or a schema
   * failure). Every refusal resyncs; what else happens depends on where it was seen:
   *
   * - Outside a resync episode, the first refusal in a row refetches at once. A further one
   *   starts its episode with a wait on the failure policy, so a peer that answers every resync
   *   with another unappliable update gets refetches at the policy's pace, not its own.
   * - While replaying held updates on a fresh snapshot, the attempt has failed: the replica is
   *   not fresh. The updates still held are dropped (the next snapshot covers them); the loop goes
   *   round again under the failure policy.
   */
  private refuse(update: LiveUpdate, reason: WireResyncReason, details: Record<string, unknown>) {
    this.refusedStreak += 1;
    const error = details['error'] ?? new Error(`wire ${this.options.label} update refused`);
    if (this.draining) {
      // drainHeldUpdates discards what is still held; the next snapshot covers it.
      this.replayRefusal = { error };
    } else if (this.refusedStreak > 1) {
      this.refusalBackoff = { error };
    }
    this.triggerResync(reason, { ...details, refusedInARow: this.refusedStreak });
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
    // refetch when no loop is running. A loop waiting out a retry delay retries now.
    const waiting = this.wakeController;
    if (!this.running) this.needsResync = true;
    // A local request: not held back by the too-large rate limit, and it serves any trailing
    // resync that was waiting for it.
    this.tooLargeAt = undefined;
    this.tooLargeTimer?.dispose();
    this.tooLargeTimer = undefined;
    this.kick();
    waiting?.abort();
    return promise;
  }

  /**
   * The owner's own first snapshot failed, timed out or was cancelled. Leaves the follower needing
   * a resync, so the next update starts one; one starts at once if updates are already held.
   * Nothing to do once seeded, while a resync runs (it seeds), or after dispose.
   */
  seedFailed(): void {
    if (this.disposed || this.isReady() || this.running) return;
    this.needsResync = true;
    if (this.heldDuringResync.length > 0) this.kick();
  }

  /**
   * Marks the follower stale and starts the resync loop without exposing a
   * promise. Failures flow through the resync failure policy, so no caller
   * can leak an unhandled rejection from this path.
   */
  invalidate(): void {
    if (this.disposed) return;
    // While a loop runs, this re-arm is honoured before the loop can end or wait: a refetch in
    // flight is followed by another, and a retry wait is cut short.
    // Only a wait that was already running is cut short: a loop this call starts may begin with
    // a refusal backoff, which the refusal that triggered it must not end. A refusal backoff
    // already running is not cut short either (see waitingOnRefusal); the resync stays needed
    // and runs when the wait ends.
    const waiting = this.waitingOnRefusal ? undefined : this.wakeController;
    this.needsResync = true;
    this.kick();
    waiting?.abort();
  }

  /** Cancels any resync retry loop and rejects pending refresh promises. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.tooLargeTimer?.dispose();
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
    const wait =
      this.tooLargeAt === undefined
        ? 0
        : this.tooLargeAt + TOO_LARGE_RESYNC_INTERVAL_MS - this.clock.now();
    if (wait > 0) {
      // The last snapshot was too large: one trailing resync at the end of the interval.
      this.tooLargeTimer ??= this.clock.schedule(
        wait,
        () => {
          this.tooLargeTimer = undefined;
          this.tooLargeAt = undefined;
          if (this.needsResync) this.kick();
        },
        { unref: true }
      );
      return;
    }
    this.running = true;
    this.holding = true;
    this.loggedDisconnectWait = false;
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
      // A repeated refusal started this episode: wait first, as after a failed attempt.
      const backoff = this.refusalBackoff;
      if (backoff) {
        this.refusalBackoff = undefined;
        if (!(await this.waitAfterFailure(backoff.error, this.nextAttempt(true), true))) return;
      }
      this.needsResync = false;
      // A refusal that arrived while waiting is answered by the refetch that starts now.
      this.refusalBackoff = undefined;
      let failure: { error: unknown; refused: boolean };
      try {
        const snapshot = await this.refetchSnapshot();
        if (this.disposed) return this.endEpisode();
        this.applySeed(snapshot);
        this.drainHeldUpdates();
        // A callback during the replay (instrumentation, onApplied) may have disposed us.
        if (this.disposed) return this.endEpisode();
        const refusal = this.replayRefusal;
        if (!refusal) {
          this.resyncAttempt = 0;
          continue;
        }
        // The snapshot was good but a held update on it was refused: this attempt failed.
        this.replayRefusal = undefined;
        failure = { error: refusal.error, refused: true };
      } catch (error) {
        if (this.disposed) return this.endEpisode();
        if (isWireError(error, 'TOO_LARGE')) return this.giveUpTooLarge(error);
        // Re-armed while this refetch was out (invalidate, reattach, a held-update overflow):
        // that trigger asked for a resync after the request was sent, so run it now rather than
        // count this failure or wait. If the transport is still down, the next refetch fails
        // without a re-arm and takes the normal path below.
        if (this.needsResync) continue;
        this.needsResync = true;
        failure = { error, refused: false };
      }
      const attempt = this.nextAttempt(failure.refused);
      if (!(await this.waitAfterFailure(failure.error, attempt, failure.refused))) return;
    }
    // Fresh: the last drain left nothing held. End the episode in this same synchronous step,
    // before any waiter resumes, so an update produced by a resumed caller applies directly.
    this.endEpisode();
    if (!this.disposed) this.settleWaiters((waiter) => waiter.resolve());
  }

  /**
   * Counts a failed attempt and returns its 1-based number. Refusals also count across episodes
   * (`refusedStreak`), so a peer that keeps sending unappliable updates escalates the backoff even
   * though each of its snapshots succeeds.
   */
  private nextAttempt(refused: boolean): number {
    this.resyncAttempt += 1;
    if (refused) this.resyncAttempt = Math.max(this.resyncAttempt, this.refusedStreak - 1);
    return this.resyncAttempt;
  }

  /**
   * Applies the failure policy to a failed attempt (a refetch that failed, or a refused update)
   * and waits out its delay. This is the follower's only timer: any trigger (invalidate,
   * reattach, refresh(), a held-update overflow) ends the wait at once. Returns false when the
   * loop must stop: the policy gave up (stale, not holding, waiters rejected; the next trigger
   * starts a new episode) or the follower was disposed.
   */
  private async waitAfterFailure(error: unknown, attempt: number, refused: boolean) {
    const failure: LiveResyncFailureContext = {
      error,
      attempt,
      topic: this.options.topic,
      label: this.options.label,
    };
    const decision = this.options.onResyncFailed(failure);
    this.options.instrumentation?.resyncFailed?.({
      topic: this.options.topic,
      error,
      attempt,
      willRetry: decision.kind === 'retry',
    });
    const logger = this.options.logger ?? ambientLog;
    if (refused) {
      logger.warn(`wire ${this.options.label} peer keeps sending updates that cannot be applied`, {
        topic: this.options.topic,
        attempt,
        refusedInARow: this.refusedStreak,
        willRetry: decision.kind === 'retry',
        delayMs: decision.kind === 'retry' ? decision.delayMs : undefined,
        error,
      });
    }
    if (decision.kind === 'give-up') {
      this.resyncAttempt = 0;
      // Stale until the next trigger, whose resync starts from a fresh snapshot.
      this.endEpisode();
      this.heldDuringResync = [];
      this.settleWaiters((waiter) => waiter.reject(toError(error)));
      return false;
    }
    if (refused) {
      // Logged above.
    } else if (isDisconnected(error)) {
      // Expected while the transport is down; a reattach normally wakes the wait below at
      // once. Logged once per episode so an outage does not flood the log.
      if (!this.loggedDisconnectWait) {
        this.loggedDisconnectWait = true;
        logger.debug(`wire ${this.options.label} resync waiting for reconnect`, {
          topic: this.options.topic,
          attempt,
        });
      }
    } else {
      logger.warn(`wire ${this.options.label} resync failed`, {
        topic: this.options.topic,
        attempt,
        willRetry: true,
        error,
      });
    }
    // The loop never stops while holding: it waits out the policy's delay, and any trigger
    // (invalidate, reattach, refresh, overflow) ends the wait early. Updates stay held, in
    // order, for the next seed; refresh() callers stay pending until a refetch succeeds.
    const wake = new AbortController();
    this.wakeController = wake;
    this.waitingOnRefusal = refused;
    try {
      await this.clock.sleep(decision.delayMs, {
        signal: AbortSignal.any([this.disposeController.signal, wake.signal]),
        unref: true,
      });
    } catch {
      if (this.disposed) {
        this.endEpisode();
        return false;
      }
      // Woken early by a trigger: retry now.
    } finally {
      if (this.wakeController === wake) {
        this.wakeController = undefined;
        this.waitingOnRefusal = false;
      }
    }
    return !this.disposed;
  }

  /** Ends the episode stale, without a retry: re-arms while the refetch was out are dropped too. */
  private giveUpTooLarge(error: WireError): void {
    // Something arrived while the fetch was out (a held update, such as the one that shrank the
    // value, or a re-arm): it cannot be applied without a base, so fetch again, rate-limited.
    const arrived = this.needsResync || this.heldDuringResync.length > 0;
    this.tooLargeAt = this.clock.now();
    this.resyncAttempt = 0;
    this.needsResync = true;
    this.endEpisode();
    this.heldDuringResync = [];
    this.settleWaiters((waiter) => waiter.reject(error));
    this.options.onTooLarge?.(error);
    if (arrived) this.kick();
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
