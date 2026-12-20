import { createEmitter, isDeepEqual, type Unsubscribe } from '@emdash/shared';
import type { LiveCursor, LiveSnapshot, LiveUpdate } from '../../api/channel';
import { type Patch, produceWithPatches } from './immer-setup';
import { assertPatchShape, clonePlainData } from './patch-safety';

export type LiveStateSourceProduceOptions = {
  mutationIds?: string[];
};

export type LiveStatePatch =
  | {
      readonly op: 'add' | 'replace';
      readonly path: readonly (string | number)[];
      readonly value: unknown;
    }
  | { readonly op: 'remove'; readonly path: readonly (string | number)[] };

export type LiveStateDiff<T> = (current: T, next: T) => readonly LiveStatePatch[] | null;

/**
 * Transport-agnostic live model.
 *
 * Holds authoritative state, emits structural Immer patches on each mutation,
 * and fans out LiveUpdate events to subscribers. One instance per logical
 * session/resource.
 *
 * Invariant: `current` is only ever *replaced* by a new reference (via
 * `produce()` and `reseed()`), never mutated in place. `snapshot()` clones on
 * the way out so the public API never leaks a live internal reference.
 *
 * Keep the state T as plain JSON (no Date/Map/Set/class instances). Patches
 * travel as opaque unknown across the wire; non-JSON values in the patched
 * result cause validation failures and resync loops on the client.
 */
export class LiveStateSource<T> {
  private readonly emitter = createEmitter<LiveUpdate>();
  private generation: number;
  private sequence = 0;

  constructor(
    private current: T,
    generation = Date.now()
  ) {
    this.generation = generation;
  }

  get cursor(): LiveCursor {
    return {
      generation: this.generation,
      sequence: this.sequence,
    };
  }

  /**
   * Returns a deep-cloned snapshot of the current state.
   * Use this to respond to the `snapshot` contract endpoint.
   */
  snapshot(): LiveSnapshot<T> {
    return {
      generation: this.generation,
      sequence: this.sequence,
      timestamp: Date.now(),
      data: structuredClone(this.current),
    };
  }

  /**
   * Mutates state via a synchronous mutator applied to an Immer draft.
   * Uses structural sharing — only objects along mutated paths are copied.
   * Emits a patch delta only when the mutation produces an effective change.
   *
   * Returns the model cursor that contains the mutation. For no-ops, this is
   * the current cursor because the authoritative state already reflected the
   * requested operation.
   */
  produce(mutator: (draft: T) => void, options: LiveStateSourceProduceOptions = {}): LiveCursor {
    const [next, patches] = produceWithPatches(
      this.current,
      mutator as (draft: object) => void
    ) as [T, Patch[], Patch[]];
    if (patches.length === 0) return this.cursor; // no-op suppression
    return this.commit(next, patches, options);
  }

  /** Replaces the complete value while retaining normal patch and no-op semantics. */
  replace(next: T, options: LiveStateSourceProduceOptions = {}): LiveCursor {
    const [value, patches] = produceWithPatches(this.current, () => next) as [T, Patch[], Patch[]];
    if (patches.length === 0) return this.cursor;
    return this.commit(value, patches, options);
  }

  /**
   * Replaces the complete value only when it differs structurally from the
   * current state, comparing directly against `current` without cloning and
   * returning the current cursor without emitting when unchanged.
   */
  replaceIfChanged(next: T, options: LiveStateSourceProduceOptions = {}): LiveCursor {
    if (isDeepEqual(this.current, next)) return this.cursor;
    return this.replace(next, options);
  }

  /**
   * Publishes `next` using a bounded patch builder, falling back to
   * `replaceIfChanged` when the builder returns `null` and skipping
   * publication when it returns an empty patch list.
   */
  replaceWithDiff(
    next: T,
    diff: LiveStateDiff<T>,
    options: LiveStateSourceProduceOptions = {}
  ): LiveCursor {
    if (Object.is(this.current, next)) return this.cursor;
    const patches = diff(this.current, next);
    if (patches === null) return this.replaceIfChanged(next, options);
    if (patches.length === 0) return this.cursor;
    const delta: Patch[] = patches.map((patch) =>
      patch.op === 'remove'
        ? { op: 'remove', path: [...patch.path] }
        : { op: patch.op, path: [...patch.path], value: clonePlainData(patch.value) }
    );
    assertPatchShape(delta);
    return this.commit(next, delta, options);
  }

  private commit(next: T, patches: Patch[], options: LiveStateSourceProduceOptions): LiveCursor {
    this.current = next;
    const baseSequence = this.sequence;
    this.sequence += 1;
    this.emitter.emit({
      generation: this.generation,
      baseSequence,
      sequence: this.sequence,
      timestamp: Date.now(),
      delta: patches,
      mutationIds: options.mutationIds,
    });
    return this.cursor;
  }

  /**
   * Resets the generation (and optionally the state) to force all connected
   * clients to resync from scratch. Sequence resets to 0. Does NOT emit —
   * clients learn of the new generation on the next delta or when they next
   * call snapshot().
   */
  reseed(next?: T): void {
    if (next !== undefined) this.current = next;
    // Strictly increasing: two reseeds within one millisecond must still differ, or a client
    // seeded from the first would accept updates from the second as if they continued it.
    this.generation = Math.max(Date.now(), this.generation + 1);
    this.sequence = 0;
  }

  subscribe(cb: (update: LiveUpdate) => void): Unsubscribe {
    return this.emitter.subscribe(cb);
  }

  dispose(): void {
    this.emitter.clear();
  }
}
