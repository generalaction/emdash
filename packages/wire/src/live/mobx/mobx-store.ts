import { isObservableArray, isObservableObject, observable, remove, runInAction, set } from 'mobx';
import type { StateStore } from '../../live/replica/store';
import type { Patch } from '../../live/state/immer-setup';
import {
  applyPatchesSafely,
  asContainer,
  assertPatchShape,
  defineOwn,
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
 * with the same own-property semantics and refusals as `applyPatchesSafely`. MobX actions do not
 * roll back, so each write records its inverse; if a patch is refused partway through a batch,
 * the earlier writes are undone inside the same action and observers see no change.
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
      runInAction(() => {
        const undo: Array<() => void> = [];
        try {
          for (let index = 0; index < patches.length; index += 1) {
            applyObservablePatch(value, patches[index]!, index, undo);
          }
        } catch (error) {
          for (let step = undo.length - 1; step >= 0; step -= 1) undo[step]!();
          throw error;
        }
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

function applyObservablePatch(root: Root, patch: Patch, index: number, undo: Array<() => void>) {
  if (patch.path.length === 0) {
    const previous = root.get();
    root.set(toObservableData(patch.value));
    undo.push(() => root.set(previous));
    return;
  }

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
    if (patch.op === 'remove') {
      const [removed] = parent.splice(position, 1);
      undo.push(() => parent.splice(position, 0, removed));
    } else if (patch.op === 'add') {
      parent.splice(position, 0, toObservableData(patch.value));
      undo.push(() => parent.splice(position, 1));
    } else {
      const previous = parent[position];
      parent[position] = toObservableData(patch.value);
      undo.push(() => {
        parent[position] = previous;
      });
    }
    return;
  }

  const key = String(segment);
  const had = Object.hasOwn(parent, key);
  const previous = had ? parent[key] : undefined;
  if (patch.op === 'remove') {
    if (!had) return;
    removeOwn(parent, key);
    undo.push(() => setOwn(parent, key, previous));
    return;
  }
  // `set` defines an own observable property; it never assigns through the prototype chain.
  setOwn(parent, key, toObservableData(patch.value));
  undo.push(() => (had ? setOwn(parent, key, previous) : removeOwn(parent, key)));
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
