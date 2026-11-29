import { isObservableObject, observable, remove, runInAction, set } from 'mobx';
import type { StateStore } from '../../live/replica/store';
import type { Patch } from '../../live/state/immer-setup';
import { applyPatchesSafely, defineOwn, UnsafePatchError } from '../../live/state/patch-safety';

export function createImmutableMobxStore<T>(): StateStore<T> {
  let ready = false;
  const value = observable.box<T | undefined>(undefined, { deep: false });

  return {
    reset(data) {
      runInAction(() => {
        ready = true;
        value.set(structuredClone(data));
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
 * Keeps an observable tree for property-level MobX tracking, plus a plain immutable shadow of the
 * same data. Each batch is applied to the shadow first: that validates the whole batch with
 * own-property semantics and fails atomically, because MobX actions do not roll back. Only a
 * batch the shadow accepted is replayed onto the observable tree.
 */
export function createReactiveMobxStore<T>(): StateStore<T> {
  let ready = false;
  let shadow: T | undefined;
  const value = observable.box<T | undefined>(undefined, { deep: false });

  return {
    reset(data) {
      const next = structuredClone(data);
      runInAction(() => {
        ready = true;
        shadow = next;
        value.set(toObservableData(next));
      });
    },
    apply(patches) {
      if (!ready) throw new Error('StateStore has not been seeded');
      const next = applyPatchesSafely(shadow as T, patches);
      runInAction(() => {
        for (const patch of patches) applyMobxPatch(value, patch);
        shadow = next;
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
      return shadow as T;
    },
  };
}

/** Replays a patch the shadow already accepted, with the same own-property semantics. */
function applyMobxPatch(root: { get(): unknown; set(value: unknown): void }, patch: Patch): void {
  if (patch.path.length === 0) {
    root.set(toObservableData(patch.value));
    return;
  }

  const parent = parentForPath(root.get(), patch.path);
  const key = patch.path[patch.path.length - 1]!;
  if (Array.isArray(parent)) {
    const index = key === '-' ? parent.length : Number(key);
    if (patch.op === 'remove') {
      parent.splice(index, 1);
    } else if (patch.op === 'add') {
      parent.splice(index, 0, toObservableData(patch.value));
    } else {
      parent[index] = toObservableData(patch.value);
    }
    return;
  }

  const record = parent as Record<string, unknown>;
  const name = String(key);
  if (patch.op === 'remove') {
    if (!Object.hasOwn(record, name)) return;
    if (isObservableObject(record)) remove(record, name);
    else delete record[name];
    return;
  }
  // `set` defines an own observable property; it never assigns through the prototype chain.
  if (isObservableObject(record)) set(record, name, toObservableData(patch.value));
  else defineOwn(record, name, toObservableData(patch.value));
}

/** Walks to the patch's parent through own properties only, never through a prototype. */
function parentForPath(root: unknown, path: Patch['path']): unknown {
  let node = root;
  for (const segment of path.slice(0, -1)) {
    if (Array.isArray(node)) {
      node = node[Number(segment)];
      continue;
    }
    if (!isObject(node) || !Object.hasOwn(node, segment)) {
      throw new UnsafePatchError(`Patch path ${JSON.stringify(path)} diverged from the shadow`);
    }
    node = (node as Record<PropertyKey, unknown>)[segment];
  }
  return node;
}

function toObservableData<T>(data: T): T {
  const cloned = structuredClone(data);
  return isObject(cloned) ? (observable(cloned) as T) : cloned;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}
