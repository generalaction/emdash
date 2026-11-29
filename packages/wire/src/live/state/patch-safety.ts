import type { Patch } from './immer-setup';

/**
 * Patch deltas arrive from the other end of a Wire connection, which may be a remote workspace
 * server the desktop does not trust. `JSON.parse` and structured clone both keep `"__proto__"`
 * as an ordinary own key, and legitimate data can contain one (a file, environment variable or
 * header literally named `__proto__`).
 *
 * Every Wire patch applier therefore uses own-property semantics:
 *
 * - a path is followed through own properties of plain objects and arrays only, so a segment
 *   such as `__proto__`, `constructor` or `toString` reaches data only when the data has that
 *   key, and never a prototype;
 * - keys are written with `Object.defineProperty`, never by assignment, so writing `__proto__`
 *   creates an own data property instead of replacing a prototype;
 * - values are copied with `structuredClone`, which also defines own properties.
 *
 * What cannot be applied as data is refused with `UnsafePatchError`, before any of the batch is
 * applied: a malformed delta, a path through a key that is not an own property of a plain
 * object or array, an array index that is not an integer in range, or a write into anything
 * other than a plain object or array.
 */
export class UnsafePatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePatchError';
  }
}

const PATCH_OPS = new Set(['add', 'replace', 'remove']);

/** Throws `UnsafePatchError` unless `delta` is a well-formed list of add/replace/remove patches. */
export function assertPatchShape(delta: unknown): asserts delta is Patch[] {
  if (!Array.isArray(delta)) throw new UnsafePatchError('Patch delta must be an array');
  for (let index = 0; index < delta.length; index += 1) {
    const patch: unknown = delta[index];
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      throw new UnsafePatchError(`Patch ${index} must be an object`);
    }
    const { op, path } = patch as { op?: unknown; path?: unknown };
    if (typeof op !== 'string' || !PATCH_OPS.has(op)) {
      throw new UnsafePatchError(`Patch ${index} has unsupported op ${describe(op)}`);
    }
    if (!Array.isArray(path)) throw new UnsafePatchError(`Patch ${index} path must be an array`);
    for (let position = 0; position < path.length; position += 1) {
      const segment: unknown = path[position];
      if (typeof segment !== 'string' && typeof segment !== 'number') {
        throw new UnsafePatchError(
          `Patch ${index} path segment ${position} must be a string or number`
        );
      }
    }
    if (path.length === 0 && op === 'remove') {
      throw new UnsafePatchError(`Patch ${index} cannot remove the root`);
    }
  }
}

/**
 * Applies `patches` to an immutable value and returns the new value, sharing every untouched
 * subtree with `base`. Equivalent to Immer's `applyPatches` for plain data, but with the
 * own-property semantics described above. The batch is atomic: on `UnsafePatchError` nothing is
 * returned and `base` is untouched.
 */
export function applyPatchesSafely<T>(base: T, patches: readonly Patch[]): T {
  assertPatchShape(patches);
  const batch: Batch = { fresh: new Set(), inserted: [] };
  let root: unknown = base;
  for (let index = 0; index < patches.length; index += 1) {
    root = applyPatch(root, patches[index]!, index, batch);
  }
  if (readNodeEnv() !== 'production') freezeBatch(batch);
  return root as T;
}

type Container = Record<string, unknown> | unknown[];

type Batch = {
  /** Containers copied during this batch; later patches may write into them in place. */
  fresh: Set<object>;
  /** Values inserted by this batch, frozen with the copies outside production. */
  inserted: unknown[];
};

function applyPatch(root: unknown, patch: Patch, index: number, batch: Batch): unknown {
  if (patch.path.length === 0) return insertValue(patch.value, batch);
  return applyAt(root, patch, 0, index, batch);
}

function applyAt(node: unknown, patch: Patch, depth: number, index: number, batch: Batch): unknown {
  const path = patch.path;
  const container = asContainer(node, patch, depth, index);
  const segment = path[depth]!;
  if (depth === path.length - 1) return writeLeaf(container, segment, patch, index, batch);

  const child = readChild(container, segment, patch, depth, index);
  const nextChild = applyAt(child, patch, depth + 1, index, batch);
  if (Object.is(nextChild, child)) return container;
  const target = writable(container, batch);
  if (Array.isArray(target)) target[Number(segment)] = nextChild;
  else defineOwn(target, String(segment), nextChild);
  return target;
}

function writeLeaf(
  container: Container,
  segment: string | number,
  patch: Patch,
  index: number,
  batch: Batch
): Container {
  if (Array.isArray(container)) {
    const position = arrayIndex(container, segment, patch, index);
    const target = writable(container, batch) as unknown[];
    if (patch.op === 'remove') target.splice(position, 1);
    else if (patch.op === 'add') target.splice(position, 0, insertValue(patch.value, batch));
    else target[position] = insertValue(patch.value, batch);
    return target;
  }

  const key = String(segment);
  if (patch.op === 'remove') {
    // Removing a key the object does not own is a no-op, as in Immer.
    if (!Object.hasOwn(container, key)) return container;
    const target = writable(container, batch) as Record<string, unknown>;
    delete target[key];
    return target;
  }
  const target = writable(container, batch) as Record<string, unknown>;
  defineOwn(target, key, insertValue(patch.value, batch));
  return target;
}

function readChild(
  container: Container,
  segment: string | number,
  patch: Patch,
  depth: number,
  index: number
): unknown {
  if (Array.isArray(container)) {
    const position = Number(segment);
    if (!Number.isInteger(position) || position < 0 || position >= container.length) {
      throw new UnsafePatchError(
        `Patch ${index} path ${describePath(patch.path)} has no array element at segment ${depth}`
      );
    }
    return container[position];
  }
  const key = String(segment);
  if (!Object.hasOwn(container, key)) {
    throw new UnsafePatchError(
      `Patch ${index} path ${describePath(patch.path)} has no own property '${key}' at segment ${depth}`
    );
  }
  return Object.getOwnPropertyDescriptor(container, key)?.value;
}

function arrayIndex(
  array: unknown[],
  segment: string | number,
  patch: Patch,
  index: number
): number {
  if (segment === '-' && patch.op === 'add') return array.length;
  const position = Number(segment);
  const limit = patch.op === 'add' ? array.length : array.length - 1;
  if (!Number.isInteger(position) || position < 0 || position > limit) {
    throw new UnsafePatchError(
      `Patch ${index} path ${describePath(patch.path)} has invalid array index ${String(segment)}`
    );
  }
  return position;
}

function asContainer(node: unknown, patch: Patch, depth: number, index: number): Container {
  if (Array.isArray(node)) return node;
  if (typeof node === 'object' && node !== null) {
    const proto: unknown = Object.getPrototypeOf(node);
    if (proto === Object.prototype || proto === null) return node as Record<string, unknown>;
  }
  throw new UnsafePatchError(
    `Patch ${index} path ${describePath(patch.path)} does not reach a plain object or array at segment ${depth}`
  );
}

/** Returns a copy of `container` owned by this batch, or the container itself if already one. */
function writable(container: Container, batch: Batch): Container {
  if (batch.fresh.has(container)) return container;
  const copy = Array.isArray(container) ? container.slice() : copyObject(container);
  batch.fresh.add(copy);
  return copy;
}

function copyObject(source: Record<string, unknown>): Record<string, unknown> {
  const copy = Object.create(Object.getPrototypeOf(source)) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    defineOwn(copy, key, Object.getOwnPropertyDescriptor(source, key)?.value);
  }
  return copy;
}

function insertValue(value: unknown, batch: Batch): unknown {
  const cloned = structuredClone(value);
  if (typeof cloned === 'object' && cloned !== null) batch.inserted.push(cloned);
  return cloned;
}

export function defineOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** Mirrors Immer's development auto-freeze for everything this batch created. */
function freezeBatch(batch: Batch): void {
  for (const value of batch.inserted) deepFreeze(value);
  for (const container of batch.fresh) Object.freeze(container);
}

function deepFreeze(value: unknown): void {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    if (typeof node !== 'object' || node === null || Object.isFrozen(node)) continue;
    if (ArrayBuffer.isView(node)) continue;
    Object.freeze(node);
    for (const key of Object.keys(node)) {
      pending.push(Object.getOwnPropertyDescriptor(node, key)?.value);
    }
  }
}

function describe(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : typeof value;
}

function describePath(path: Patch['path']): string {
  return JSON.stringify(path);
}

// Structural declaration keeps this browser-reachable file free of node
// ambient types; the typeof guard already handles environments without it.
declare const process: { env: Record<string, string | undefined> } | undefined;

function readNodeEnv(): string | undefined {
  return typeof process !== 'undefined' ? process.env['NODE_ENV'] : undefined;
}
