import {
  isObservableArray,
  isObservableObject,
  observable,
  remove,
  runInAction,
  set,
  untracked,
} from 'mobx';
import type { StateStore } from '../../live/replica/store';
import type { Patch } from '../../live/state/immer-setup';
import {
  applyPatchesSafely,
  asContainer,
  assertPatchShape,
  clonePlainData,
  defineOwn,
  isPlainContainer,
  leafArrayIndex,
  readOwnChild,
} from '../../live/state/patch-safety';

export function createImmutableMobxStore<T>(): StateStore<T> {
  let ready = false;
  const value = observable.box<T | undefined>(undefined, { deep: false });

  return {
    reset(data) {
      // The materializer hands over a private copy; keep it.
      runInAction(() => {
        ready = true;
        value.set(data);
      });
    },
    apply(patches) {
      const current = value.get();
      if (!ready) throw new Error('StateStore has not been seeded');
      const next = applyPatchesSafely(current as T, patches);
      runInAction(() => value.set(next));
      return next;
    },
    current() {
      const current = value.get();
      if (!ready) throw new Error('StateStore has not been seeded');
      return current as T;
    },
    serialize() {
      const current = value.get();
      if (!ready) throw new Error('StateStore has not been seeded');
      return current as T;
    },
  };
}

/**
 * Keeps an observable tree for property-level MobX tracking and applies patches to it in place,
 * with the same own-property semantics and refusals as `applyPatchesSafely`. MobX reports every
 * write at once (`observe` callbacks run synchronously, reactions are queued), and actions do not
 * roll back, so a batch is validated read-only against the tree first, simulating earlier patches
 * of the batch on a small overlay. Only a batch that validates is applied; a refused batch never
 * touches an observable.
 */
export function createReactiveMobxStore<T>(): StateStore<T> {
  let ready = false;
  const value = observable.box<T | undefined>(undefined, { deep: false });

  return {
    reset(data) {
      runInAction(() => {
        ready = true;
        value.set(toObservableData(data));
      });
    },
    apply(patches) {
      if (!ready) throw new Error('StateStore has not been seeded');
      assertPatchShape(patches);
      untracked(() => validateBatch(value.get(), patches));
      runInAction(() => {
        for (const patch of patches) applyObservablePatch(value, patch);
      });
      return value.get() as T;
    },
    current() {
      const current = value.get();
      if (!ready) throw new Error('StateStore has not been seeded');
      return current as T;
    },
    serialize() {
      if (!ready) throw new Error('StateStore has not been seeded');
      // `toJS` assigns keys, which would drop an own `__proto__` key; copy with own-property
      // semantics instead.
      return toPlainData(value.get()) as T;
    },
  };
}

type Root = { get(): unknown; set(value: unknown): void };

/**
 * Throws `UnsafePatchError` if any patch of the batch cannot be applied, without writing
 * anything. Later patches are checked against the effect of earlier ones: object keys an earlier
 * patch set or removed, and arrays it spliced, are tracked on an overlay keyed by the container.
 */
function validateBatch(root: unknown, patches: readonly Patch[]): void {
  const keys = new Map<object, Map<string, { value: unknown } | undefined>>();
  const arrays = new Map<object, unknown[]>();
  let currentRoot = root;

  const read = (node: unknown, patch: Patch, depth: number, index: number): unknown => {
    const container = asContainer(node, patch, depth, index);
    const segment = patch.path[depth]!;
    if (Array.isArray(container)) {
      return readOwnChild(arrays.get(container) ?? container, segment, patch, depth, index);
    }
    const overlay = keys.get(container);
    const key = String(segment);
    if (overlay?.has(key)) {
      const entry = overlay.get(key);
      if (entry) return entry.value;
      // Removed earlier in the batch: same refusal as a key the data never had.
      return readOwnChild({}, segment, patch, depth, index);
    }
    return readOwnChild(container, segment, patch, depth, index);
  };

  for (let index = 0; index < patches.length; index += 1) {
    const patch = patches[index]!;
    // The last patch's effect is never read, so it needs no overlay entry.
    const record = index < patches.length - 1;
    // Overlay entries need their own identity: a local producer may insert the same object at
    // two paths. clonePlainData copies shared references separately. Only values a later patch
    // can reach are recorded, so a single-patch batch copies nothing.
    const recorded = () => clonePlainData(patch.value);
    if (patch.path.length === 0) {
      currentRoot = record ? recorded() : patch.value;
      continue;
    }
    const last = patch.path.length - 1;
    let node = currentRoot;
    for (let depth = 0; depth < last; depth += 1) node = read(node, patch, depth, index);
    const parent = asContainer(node, patch, last, index);
    const segment = patch.path[last]!;

    if (Array.isArray(parent)) {
      const current = arrays.get(parent) ?? parent;
      const position = leafArrayIndex(current, segment, patch, index);
      if (!record) continue;
      const next = arrays.get(parent) ?? parent.slice();
      if (patch.op === 'remove') next.splice(position, 1);
      else if (patch.op === 'add') next.splice(position, 0, recorded());
      else next[position] = recorded();
      arrays.set(parent, next);
      continue;
    }

    if (!record) continue;
    const key = String(segment);
    let overlay = keys.get(parent);
    if (!overlay) {
      overlay = new Map();
      keys.set(parent, overlay);
    }
    if (patch.op === 'remove') {
      const present = overlay.has(key)
        ? overlay.get(key) !== undefined
        : Object.hasOwn(parent, key);
      if (present) overlay.set(key, undefined);
    } else {
      overlay.set(key, { value: recorded() });
    }
  }
}

/** Applies a patch that `validateBatch` accepted, with the same own-property semantics. */
function applyObservablePatch(root: Root, patch: Patch): void {
  if (patch.path.length === 0) {
    root.set(toObservableData(patch.value));
    return;
  }
  const index = 0;
  let node: unknown = root.get();
  for (let depth = 0; depth < patch.path.length - 1; depth += 1) {
    node = readOwnChild(
      asContainer(node, patch, depth, index),
      patch.path[depth]!,
      patch,
      depth,
      index
    );
  }
  const depth = patch.path.length - 1;
  const parent = asContainer(node, patch, depth, index);
  const segment = patch.path[depth]!;

  if (Array.isArray(parent)) {
    const position = leafArrayIndex(parent, segment, patch, index);
    if (patch.op === 'remove') parent.splice(position, 1);
    else if (patch.op === 'add') parent.splice(position, 0, toObservableData(patch.value));
    else parent[position] = toObservableData(patch.value);
    return;
  }

  const key = String(segment);
  if (patch.op === 'remove') {
    if (Object.hasOwn(parent, key)) removeOwn(parent, key);
    return;
  }
  // `set` defines an own observable property; it never assigns through the prototype chain.
  setOwn(parent, key, toObservableData(patch.value));
}

function setOwn(target: Record<string, unknown>, key: string, next: unknown): void {
  if (isObservableObject(target)) set(target, key, next);
  else defineOwn(target, key, next);
}

function removeOwn(target: Record<string, unknown>, key: string): void {
  if (isObservableObject(target)) remove(target, key);
  else delete target[key];
}

/** `observable()` copies plain data into new observables; the source is neither kept nor changed. */
function toObservableData<T>(data: T): T {
  return isObject(data) ? (observable(data) as T) : data;
}

function toPlainData(node: unknown): unknown {
  if (!isObject(node)) return node;
  // Dates, maps, typed arrays and other non-plain values are returned as they are, as `toJS` does.
  if (!isObservableObject(node) && !isObservableArray(node) && !isPlainContainer(node)) return node;
  if (Array.isArray(node) || isObservableArray(node)) {
    const array = node as unknown[];
    const out = new Array<unknown>(array.length);
    for (let index = 0; index < array.length; index += 1) out[index] = toPlainData(array[index]);
    return out;
  }
  const record = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) defineOwn(out, key, toPlainData(record[key]));
  return out;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}
