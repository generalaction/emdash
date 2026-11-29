import { observable, runInAction, toJS } from 'mobx';
import type { StateStore } from '../../live/replica/store';
import { applyPatches, type Patch } from '../../live/state/immer-setup';
import { assertSafePatches, UnsafePatchError } from '../../live/state/patch-safety';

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
      assertSafePatches(patches);
      const next = applyPatches(current as object, patches) as T;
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
      // Validate the whole batch before touching observable state: MobX actions do not roll
      // back, so a patch refused halfway through would leave a partial apply behind.
      assertSafePatches(patches);
      runInAction(() => {
        for (const patch of patches) {
          applyMobxPatch(value, patch);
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
      const current = value.get();
      if (!ready) throw new Error('StateStore has not been seeded');
      return toJS(current) as T;
    },
  };
}

function applyMobxPatch(root: { get(): unknown; set(value: unknown): void }, patch: Patch): void {
  if (patch.path.length === 0) {
    if (patch.op === 'remove') {
      root.set(undefined);
    } else {
      root.set(toObservableData(patch.value));
    }
    return;
  }

  const parent = parentForPath(root.get(), patch.path);
  const key = patch.path[patch.path.length - 1];
  if (Array.isArray(parent)) {
    const index = arrayIndex(parent, key, patch);
    if (patch.op === 'remove') {
      parent.splice(index, 1);
    } else if (patch.op === 'add') {
      parent.splice(index, 0, toObservableData(patch.value));
    } else {
      parent[index] = toObservableData(patch.value);
    }
    return;
  }

  if (!isObject(parent)) {
    throw new Error(`Cannot apply patch to non-object parent at ${patch.path.join('.')}`);
  }

  // `assertSafePatches` has refused `__proto__`, so these writes only touch own data
  // properties of the observable parent.
  const record = parent as Record<PropertyKey, unknown>;
  if (patch.op === 'remove') {
    delete record[key];
  } else {
    record[key] = toObservableData(patch.value);
  }
}

/** Walks to the patch's parent through own properties only, never through a prototype. */
function parentForPath(root: unknown, path: Patch['path']): unknown {
  let node = root;
  for (const segment of path.slice(0, -1)) {
    if (!isObject(node)) throw new Error(`Cannot traverse non-object patch path ${path.join('.')}`);
    if (Array.isArray(node)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= node.length) {
        throw new UnsafePatchError(`Patch path ${path.join('.')} has no array element ${segment}`);
      }
      node = node[index];
      continue;
    }
    if (!Object.hasOwn(node, segment)) {
      throw new UnsafePatchError(`Patch path ${path.join('.')} has no own property ${segment}`);
    }
    node = (node as Record<PropertyKey, unknown>)[segment];
  }
  return node;
}

function arrayIndex(parent: unknown[], key: string | number, patch: Patch): number {
  if (key === '-' && patch.op === 'add') return parent.length;
  const index = Number(key);
  const limit = patch.op === 'add' ? parent.length : parent.length - 1;
  if (!Number.isInteger(index) || index < 0 || index > limit) {
    throw new UnsafePatchError(`Patch path ${patch.path.join('.')} has invalid array index ${key}`);
  }
  return index;
}

function toObservableData<T>(data: T): T {
  const cloned = structuredClone(data);
  return isObject(cloned) ? (observable(cloned) as T) : cloned;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}
