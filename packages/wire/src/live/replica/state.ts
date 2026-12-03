import { createEmitter, type Unsubscribe } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import type { Clock } from '@emdash/shared/scheduling';
import type { z } from 'zod';
import type {
  LiveCursor,
  LiveSnapshot,
  LiveSource,
  LiveSubscribeOptions,
  LiveUpdate,
} from '../../api/channel';
import type { LiveClientHandle } from '../../api/client';
import type { WireInstrumentation } from '../../api/instrumentation';
import { revokeReceivedCopy } from '../../api/ownership';
import { WireError } from '../../api/protocol';
import { resyncRetry, type LiveResyncFailurePolicy } from '../follower';
import { LiveStateClient, type LiveChangeMeta } from '../state';
import { LiveStateWaiters } from '../state/waiters';
import { createPlainStore, type StateStore } from './store';

export type ReplicaStateOptions<T> = {
  store?: StateStore<T>;
  schema?: z.ZodType<T>;
  onChange?: (value: T, meta: LiveChangeMeta) => void;
  /** Resync failure policy; production replicas retry until success or dispose. */
  onResyncFailed?: LiveResyncFailurePolicy;
  instrumentation?: WireInstrumentation;
  logger?: Logger;
  clock?: Clock;
};

type ReplicaStateChange<T> = {
  value: T;
  meta: LiveChangeMeta;
};

export class ReplicaState<T> implements LiveSource {
  readonly ready: Promise<void>;

  private readonly emitter = createEmitter<LiveUpdate>();
  /** Downstream subscribers, which receive the same update objects this replica applies. */
  private subscribers = 0;
  private readonly changeEmitter = createEmitter<ReplicaStateChange<T>>();
  private readonly errorEmitter = createEmitter<WireError>();
  /** Subscribe options of downstream subscribers (served onward): errors and gaps go to them. */
  private readonly downstream = new Set<LiveSubscribeOptions>();
  /** The value is too large to transfer; cleared by the next seed. */
  private tooLarge: WireError | undefined;
  private readonly client: LiveStateClient<T>;
  private readonly store: StateStore<T>;
  private readonly localWaiters: LiveStateWaiters;
  private readonly detachPromise: Promise<Unsubscribe>;
  private localGeneration = nextGeneration();
  private localSequence = 0;
  private upstreamBase: LiveCursor | undefined;
  private disposed = false;

  constructor(
    private readonly handle: LiveClientHandle<T>,
    private readonly deps: ReplicaStateOptions<T> = {}
  ) {
    this.store = deps.store ?? createPlainStore<T>();
    this.localWaiters = new LiveStateWaiters(() => this.localCursor(), { clock: deps.clock });
    this.client = new LiveStateClient<T>(
      deps.schema,
      () => handle.snapshot(),
      (value, meta) => this.handleChange(value, meta),
      {
        instrumentation: deps.instrumentation,
        logger: deps.logger,
        clock: deps.clock,
        topic: handle.topic,
        label: 'replica model',
        store: this.store,
        onResyncFailed: deps.onResyncFailed ?? resyncRetry(),
        onSeeded: () => this.handleSeeded(),
        onApplied: (update) => this.handleApplied(update),
        onTooLarge: (error) => this.handleTooLarge(error),
      }
    );
    this.detachPromise = handle.attach((update) => this.applyUpdate(update), {
      onReattach: () => this.client.invalidate(),
      // A retrying TOO_LARGE: the peer stops sending updates until the value fits, then gaps.
      onReattachError: (error) => {
        if (error.code === 'TOO_LARGE') this.handleTooLarge(error);
      },
    });
    const firstSnapshot = handle.snapshot();
    // A failed first snapshot leaves the follower to resync on the next update, as before.
    void firstSnapshot.catch(() => {
      if (!this.disposed) this.client.seedFailed();
    });
    // A first value too large to transfer is a state, not a failure: the replica is ready but
    // unseeded and in error, stays attached, and the peer's gap seeds it once the value fits.
    const seededOrTooLarge = firstSnapshot.then(
      (snapshot) => () => this.seed(snapshot),
      (error: unknown) => {
        if (!(error instanceof WireError) || error.code !== 'TOO_LARGE') throw error;
        return () => this.handleTooLarge(error);
      }
    );
    this.ready = Promise.all([seededOrTooLarge, this.detachPromise]).then(([settle]) => settle());
  }

  current(): T {
    return this.store.current();
  }

  get cursor(): LiveCursor | undefined {
    return this.client.cursor;
  }

  /** True while a resync is needed or in flight, including after a give-up or a too-large value. */
  get stale(): boolean {
    return this.client.stale || this.tooLarge !== undefined;
  }

  /** Set while the value is too large to transfer; `current()` throws if it was never seeded. */
  get error(): WireError | undefined {
    return this.tooLarge;
  }

  /**
   * The value became too large to transfer (`TOO_LARGE`): the replica keeps its last value, is
   * stale, and does not retry on its own. A later value that fits reseeds it (`onChange`).
   */
  onError(cb: (error: WireError) => void): Unsubscribe {
    return this.errorEmitter.subscribe(cb);
  }

  seed(snapshot: LiveSnapshot<T>): void {
    this.client.seed(snapshot);
  }

  applyUpdate(update: LiveUpdate): void {
    // Re-published to downstream subscribers: more than one reader, so this replica must not
    // keep the update's values by reference (see api/ownership.ts).
    if (this.subscribers > 0) revokeReceivedCopy(update);
    this.client.applyUpdate(update);
  }

  refresh(): Promise<void> {
    return this.client.refresh();
  }

  async snapshot(): Promise<LiveSnapshot<unknown>> {
    await this.ready;
    // Too large now, seeded or not: a downstream follower must not take the last value as fresh.
    if (this.tooLarge) throw this.tooLarge;
    return {
      generation: this.localGeneration,
      sequence: this.localSequence,
      timestamp: Date.now(),
      data: structuredClone(this.store.serialize()),
    };
  }

  /**
   * Served onward, a downstream follower sees what this replica sees: a too-large value as a
   * retrying error, and each reseed (a new local generation) as a gap, so it resyncs at once.
   */
  subscribe(cb: (update: LiveUpdate) => void, options: LiveSubscribeOptions = {}): Unsubscribe {
    const unsubscribe = this.emitter.subscribe(cb);
    this.downstream.add(options);
    this.subscribers += 1;
    let subscribed = true;
    // Already too large: a new subscriber is told too (after subscribe() returns).
    if (this.tooLarge) {
      queueMicrotask(() => {
        if (subscribed && !this.disposed && this.tooLarge) {
          options.onError?.(this.tooLarge, { retrying: true });
        }
      });
    }
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.subscribers -= 1;
      this.downstream.delete(options);
      unsubscribe();
    };
  }

  onChange(cb: (value: T, meta: LiveChangeMeta) => void): Unsubscribe {
    return this.changeEmitter.subscribe(({ value, meta }) => cb(value, meta));
  }

  waitForCursor(target: LiveCursor, timeoutMs = 15_000): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('ReplicaState disposed'));
    return this.client.waitForCursor(target, timeoutMs);
  }

  waitForLocalCursor(target: LiveCursor, timeoutMs = 15_000): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('ReplicaState disposed'));
    return this.localWaiters.waitForCursor(target, timeoutMs);
  }

  waitForMutation(mutationId: string, timeoutMs = 15_000): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('ReplicaState disposed'));
    return this.client.waitForMutation(mutationId, timeoutMs);
  }

  localCursorFor(upstream: LiveCursor): LiveCursor {
    const current = this.cursor;
    if (
      !current ||
      !this.upstreamBase ||
      current.generation !== upstream.generation ||
      this.upstreamBase.generation !== upstream.generation
    ) {
      return this.localCursor();
    }

    return {
      generation: this.localGeneration,
      sequence: Math.max(0, upstream.sequence - this.upstreamBase.sequence),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.localWaiters.rejectAll(new Error('ReplicaState disposed'));
    this.client.dispose();
    this.emitter.clear();
    this.changeEmitter.clear();
    this.errorEmitter.clear();
    (await this.detachPromise)();
  }

  /**
   * Renumbers the local generation before the seed change fans out. Every seed,
   * including a resync or refresh, restarts local sequence 0 at the seeded
   * upstream cursor, so `localCursorFor` must translate from that cursor.
   */
  private handleSeeded(): void {
    this.tooLarge = undefined;
    this.upstreamBase = this.client.cursor;
    this.localGeneration = nextGeneration(this.localGeneration);
    this.localSequence = 0;
    for (const options of this.downstream) options.onGap?.();
  }

  /** Re-emits the applied update under local numbering before the change fans out. */
  private handleApplied(update: LiveUpdate): void {
    const baseSequence = this.localSequence;
    this.localSequence += 1;
    this.emitter.emit({
      generation: this.localGeneration,
      baseSequence,
      sequence: this.localSequence,
      timestamp: update.timestamp,
      delta: update.delta,
      mutationIds: update.mutationIds,
    });
  }

  private handleTooLarge(error: WireError): void {
    if (this.disposed || this.tooLarge) return;
    // Taken before the error is set: a subscriber added from a callback below is told once, by
    // subscribe(); one removed meanwhile is not told.
    const told = [...this.downstream];
    this.tooLarge = error;
    this.errorEmitter.emit(error);
    for (const options of told) {
      if (this.disposed) return;
      if (this.downstream.has(options)) options.onError?.(error, { retrying: true });
    }
  }

  private handleChange(value: T, meta: LiveChangeMeta): void {
    this.deps.onChange?.(value, meta);
    this.changeEmitter.emit({ value, meta });
    this.localWaiters.flushCursorWaiters();
  }

  private localCursor(): LiveCursor {
    return {
      generation: this.localGeneration,
      sequence: this.localSequence,
    };
  }
}

function nextGeneration(previous = 0): number {
  return Math.max(Date.now(), previous + 1);
}
