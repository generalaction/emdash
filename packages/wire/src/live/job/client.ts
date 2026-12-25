import { createEmitter, type SerializedError, type Unsubscribe } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import type { Clock } from '@emdash/shared/scheduling';
import type { z } from 'zod';
import type { LiveSnapshot, LiveUpdate } from '../../api/channel';
import type { WireInstrumentation } from '../../api/instrumentation';
import type { LiveResyncFailurePolicy } from '../follower';
import type { LiveJobState } from '../protocol';
import { LiveStateClient, type LiveChangeMeta } from '../state';

export type LiveJobClientDeps<P, R, E> = {
  refetchSnapshot: () => Promise<LiveSnapshot<LiveJobState<P, R, E>>>;
  /** Required policy deciding what happens when a resync refetch fails. */
  onResyncFailed: LiveResyncFailurePolicy;
  onState?: (state: LiveJobState<P, R, E>) => void;
  instrumentation?: WireInstrumentation;
  logger?: Logger;
  topic?: string;
  clock?: Clock;
};

export class LiveJobFailedError<E> extends Error {
  constructor(
    readonly error: E | undefined,
    options: { cause?: SerializedError } = {}
  ) {
    super('Live job failed');
    this.name = 'LiveJobFailedError';
    this.cause = options.cause;
  }
}

export class LiveJobCancelledError extends Error {
  constructor() {
    super('Live job cancelled');
    this.name = 'LiveJobCancelledError';
  }
}

export class LiveJobClient<P, R, E> {
  readonly result: Promise<R>;

  private readonly progressEmitter = createEmitter<P>();
  private readonly model: LiveStateClient<LiveJobState<P, R, E>>;
  private lastProgressCount = 0;
  private hasSeeded = false;
  private settled = false;
  private disposed = false;
  private resolveResult!: (result: R) => void;
  private rejectResult!: (err: unknown) => void;

  constructor(
    stateSchema: z.ZodType<LiveJobState<P, R, E>>,
    private readonly deps: LiveJobClientDeps<P, R, E>
  ) {
    this.result = new Promise<R>((resolve, reject) => {
      this.resolveResult = resolve;
      this.rejectResult = reject;
    });
    this.model = new LiveStateClient<LiveJobState<P, R, E>>(
      stateSchema,
      deps.refetchSnapshot,
      (state, meta) => this.handleState(state, meta),
      {
        onResyncFailed: deps.onResyncFailed,
        onTooLarge: (error) => this.fail(error),
        instrumentation: deps.instrumentation,
        logger: deps.logger,
        topic: deps.topic,
        clock: deps.clock,
      }
    );
  }

  getState(): LiveJobState<P, R, E> | undefined {
    return this.model.getSnapshot();
  }

  seed(snapshot: LiveSnapshot<LiveJobState<P, R, E>>): void {
    this.model.seed(snapshot);
  }

  applyUpdate(update: LiveUpdate): void {
    this.model.applyUpdate(update);
  }

  /** The owner's first snapshot failed; see `LiveFollower.seedFailed`. */
  seedFailed(): void {
    this.model.seedFailed();
  }

  /**
   * The job's state cannot be transferred (`TOO_LARGE`): its result will never arrive, so it
   * rejects with that error now. No-op once the job settled.
   */
  fail(error: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.rejectResult(error);
  }

  /** Triggers a resync without exposing a promise; failures follow the policy. */
  invalidate(): void {
    this.model.invalidate();
  }

  onProgress(cb: (progress: P) => void): Unsubscribe {
    return this.progressEmitter.subscribe(cb);
  }

  /** Stops resyncing and drops the progress listeners. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.progressEmitter.clear();
    this.model.dispose();
  }

  private handleState(state: LiveJobState<P, R, E>, meta: LiveChangeMeta): void {
    this.deps.onState?.(state);

    if (state.status === 'running') {
      this.emitNewProgress(state, meta);
      return;
    }

    this.settle(state);
  }

  private emitNewProgress(
    state: Extract<LiveJobState<P, R, E>, { status: 'running' }>,
    meta: LiveChangeMeta
  ): void {
    // The first seed restates retained progress the caller never subscribed
    // for; record the count without emitting. Later seeds (resyncs) fall
    // through so progress missed during a gap is caught up — the count-based
    // range below already prevents re-emitting anything seen before.
    if (meta.kind === 'seed' && !this.hasSeeded) {
      this.hasSeeded = true;
      this.lastProgressCount = state.progressCount;
      return;
    }
    if (meta.kind === 'seed') this.hasSeeded = true;

    if (state.progressCount <= this.lastProgressCount) return;

    const retainedStartCount = state.progressCount - state.progress.length;
    const firstNewCount = this.lastProgressCount + 1;
    const firstEmittableCount = Math.max(firstNewCount, retainedStartCount + 1);
    const startIndex = firstEmittableCount - retainedStartCount - 1;

    for (const progress of state.progress.slice(startIndex)) {
      this.progressEmitter.emit(progress);
    }
    this.lastProgressCount = state.progressCount;
  }

  private settle(state: LiveJobState<P, R, E>): void {
    if (this.settled) return;
    this.settled = true;

    if (state.status === 'succeeded') {
      this.resolveResult(state.result);
    } else if (state.status === 'failed') {
      this.rejectResult(new LiveJobFailedError(state.error, { cause: state.cause }));
    } else if (state.status === 'cancelled') {
      this.rejectResult(new LiveJobCancelledError());
    }
  }
}
