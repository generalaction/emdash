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
 *   creates an own data property instead of replacing a prototype.
 *
 * What cannot be applied as data is refused with `UnsafePatchError`, before any of the batch is
 * applied: a malformed delta, a path through a key that is not an own property of a plain
 * object or array, an array index that is not a canonical integer in range, or a write into
 * anything other than a plain object or array.
 */
export class UnsafePatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePatchError';
  }
}

const PATCH_OPS = new Set(['add', 'replace', 'remove']);
const CANONICAL_INDEX = /^(?:0|[1-9]\d*)$/;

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
 *
 * Ownership: patch values become part of the returned state without being copied, as Immer does
 * for a root replace. Callers hand over values nobody mutates afterwards: Wire deltas freshly
 * deserialized by the transport, or Immer patch values, which are immutable. This function never
 * mutates `base` or a patch value; it copies a container before writing into it unless the
 * container was itself created by this batch.
 */
export function applyPatchesSafely<T>(base: T, patches: readonly Patch[]): T {
  assertPatchShape(patches);
  const batch: Batch = { fresh: new Set(), inserted: [], raw: new Set() };
  let root: unknown = base;
  for (let index = 0; index < patches.length; index += 1) {
    root = applyPatch(root, patches[index]!, index, batch);
  }
  if (readNodeEnv() !== 'production') freezeBatch(batch);
  return root as T;
}

/**
 * Returns `segment` as an array index if it is a canonical non-negative integer (`0`, `7`, `"12"`;
 * not `""`, `" "`, `"01"`, `"1e0"`, `"-0"` or `-0`), otherwise `undefined`.
 */
export function toArrayIndex(segment: string | number): number | undefined {
  if (typeof segment === 'number') {
    return Number.isSafeInteger(segment) && segment >= 0 && !Object.is(segment, -0)
      ? segment
      : undefined;
  }
  if (!CANONICAL_INDEX.test(segment)) return undefined;
  const index = Number(segment);
  return Number.isSafeInteger(index) ? index : undefined;
}

export type Container = Record<string, unknown> | unknown[];

/** True for arrays and for objects whose prototype is `Object.prototype` or `null`. */
export function isPlainContainer(value: unknown): value is Container {
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Resolves the array index a leaf patch addresses, or throws `UnsafePatchError`. `add` also
 * accepts the index one past the end and `-` (append); `replace` and `remove` need an existing
 * element.
 */
export function leafArrayIndex(
  array: { length: number },
  segment: string | number,
  patch: Patch,
  index: number
): number {
  if (segment === '-' && patch.op === 'add') return array.length;
  const position = toArrayIndex(segment);
  const limit = patch.op === 'add' ? array.length : array.length - 1;
  if (position === undefined || position > limit) {
    throw new UnsafePatchError(
      `Patch ${index} path ${describePath(patch.path)} has invalid array index ${String(segment)}`
    );
  }
  return position;
}

/** Reads the child a non-leaf path segment addresses through own properties, or throws. */
export function readOwnChild(
  container: Container,
  segment: string | number,
  patch: Patch,
  depth: number,
  index: number
): unknown {
  if (Array.isArray(container)) {
    const position = toArrayIndex(segment);
    if (position === undefined || position >= container.length) {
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
  // An own property shadows anything inherited, including the `__proto__` accessor.
  return container[key];
}

/** Returns `node` as a plain container, or throws `UnsafePatchError`. */
export function asContainer(node: unknown, patch: Patch, depth: number, index: number): Container {
  if (isPlainContainer(node)) return node;
  throw new UnsafePatchError(
    `Patch ${index} path ${describePath(patch.path)} does not reach a plain object or array at segment ${depth}`
  );
}

/**
 * Deep-copies plain data (plain or null-prototype objects and arrays) with own-property
 * semantics: a `__proto__` key stays an own data property, array holes stay holes and
 * null-prototype objects keep their null prototype. Anything else (Date, Map, typed arrays, …) is
 * copied with `structuredClone`, as is a value nested deeper than a cycle-safe limit. Shared
 * references are copied separately, as a JSON round trip would.
 */
export function clonePlainData<T>(value: T): T {
  try {
    return cloneNode(value, 0) as T;
  } catch (error) {
    if (error === TOO_DEEP) return structuredClone(value);
    throw error;
  }
}

const MAX_CLONE_DEPTH = 1_000;
const TOO_DEEP = Symbol('too-deep');

function cloneNode(value: unknown, depth: number): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (depth > MAX_CLONE_DEPTH) throw TOO_DEEP;
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let index = 0; index < value.length; index += 1) {
      if (index in value) out[index] = cloneNode(value[index], depth + 1);
    }
    return out;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return structuredClone(value);
  const source = value as Record<string, unknown>;
  const out = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
  const keys = Object.keys(source);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    const child = cloneNode(source[key], depth + 1);
    // `out` is fresh, so only the inherited `__proto__` accessor could intercept an assignment.
    if (key === '__proto__') defineOwn(out, key, child);
    else out[key] = child;
  }
  return out;
}

type Batch = {
  /** Containers copied during this batch; later patches may write into them in place. */
  fresh: Set<object>;
  /** Values inserted by this batch, frozen with the copies outside production. */
  inserted: unknown[];
  /**
   * Values inserted below the root by this batch, and copies of them. Immer applies later patches
   * to these as plain values rather than drafts, which only matters for array holes (below).
   */
  raw: Set<object>;
};

function applyPatch(root: unknown, patch: Patch, index: number, batch: Batch): unknown {
  // Immer makes the last root replacement the base it drafts from, so it is not a raw value.
  if (patch.path.length === 0) return insertValue(patch.value, batch, false);
  return applyAt(root, patch, 0, index, batch, false);
}

function applyAt(
  node: unknown,
  patch: Patch,
  depth: number,
  index: number,
  batch: Batch,
  insideRaw: boolean
): unknown {
  const path = patch.path;
  const container = asContainer(node, patch, depth, index);
  const raw = insideRaw || batch.raw.has(container);
  const segment = path[depth]!;
  if (depth === path.length - 1) return writeLeaf(container, segment, patch, index, batch, raw);

  const child = readOwnChild(container, segment, patch, depth, index);
  const nextChild = applyAt(child, patch, depth + 1, index, batch, raw);
  if (Object.is(nextChild, child)) return container;
  const target = writable(container, batch, raw);
  if (Array.isArray(target)) target[toArrayIndex(segment)!] = nextChild;
  else defineOwn(target, String(segment), nextChild);
  return target;
}

function writeLeaf(
  container: Container,
  segment: string | number,
  patch: Patch,
  index: number,
  batch: Batch,
  raw: boolean
): Container {
  if (Array.isArray(container)) {
    const position = leafArrayIndex(container, segment, patch, index);
    const target = writable(container, batch, raw) as unknown[];
    if (patch.op === 'replace') {
      target[position] = insertValue(patch.value, batch);
      return target;
    }
    if (patch.op === 'remove') target.splice(position, 1);
    else target.splice(position, 0, insertValue(patch.value, batch));
    // Immer's array draft turns every hole a splice moves into an explicit `undefined`, while a
    // raw value keeps its holes; do the same so sparse arrays end up identical. (Arrays from
    // JSON have no holes.)
    if (!raw) {
      for (let slot = position; slot < target.length; slot += 1) {
        if (!(slot in target)) target[slot] = undefined;
      }
    }
    return target;
  }

  const key = String(segment);
  if (patch.op === 'remove') {
    // Removing a key the object does not own is a no-op, as in Immer.
    if (!Object.hasOwn(container, key)) return container;
    const target = writable(container, batch, raw) as Record<string, unknown>;
    delete target[key];
    return target;
  }
  const target = writable(container, batch, raw) as Record<string, unknown>;
  defineOwn(target, key, insertValue(patch.value, batch));
  return target;
}

/** Returns a copy of `container` owned by this batch, or the container itself if already one. */
function writable(container: Container, batch: Batch, raw: boolean): Container {
  if (batch.fresh.has(container)) return container;
  const copy = Array.isArray(container) ? container.slice() : copyObject(container);
  batch.fresh.add(copy);
  if (raw) batch.raw.add(copy);
  return copy;
}

function copyObject(source: Record<string, unknown>): Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(source);
  const copy = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
  const keys = Object.keys(source);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (key === '__proto__') defineOwn(copy, key, source[key]);
    else copy[key] = source[key];
  }
  return copy;
}

function insertValue(value: unknown, batch: Batch, raw = true): unknown {
  if (typeof value === 'object' && value !== null) {
    batch.inserted.push(value);
    if (raw) batch.raw.add(value);
  }
  return value;
}

export function defineOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** Mirrors Immer's development auto-freeze for everything this batch created or inserted. */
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
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) pending.push(node[index]);
      continue;
    }
    const record = node as Record<string, unknown>;
    for (const key of Object.keys(record)) pending.push(record[key]);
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
