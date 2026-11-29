import type { Patch } from './immer-setup';

/**
 * Patch deltas arrive from the other end of a Wire connection, which may be a remote
 * workspace server the desktop does not trust. Every patch applier (Immer's and the
 * hand-written MobX one) resolves path segments and copies values with ordinary property
 * access, so a crafted `__proto__` key can reach a prototype instead of state:
 *
 * - `__proto__` anywhere in a path resolves to (or replaces) a prototype.
 * - `constructor` before the last segment resolves to the `Object`/`Array` function, whose
 *   `prototype` is the global prototype.
 * - an own `__proto__` key inside a patch value (which `JSON.parse` creates) swaps the
 *   prototype of the inserted object when an applier copies the value key by key.
 *
 * `constructor` and `prototype` are ordinary data keys as the last segment and inside values,
 * so they stay accepted there. This is the same set Immer refuses for paths, extended to
 * final segments and to values; every rejected patch was already unappliable or silently
 * mis-applied before.
 */
export class UnsafePatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafePatchError';
  }
}

const PATCH_OPS = new Set(['add', 'replace', 'remove']);

/**
 * Throws `UnsafePatchError` unless `delta` is a well-formed patch list that cannot reach a
 * prototype. Validates the whole list before returning so callers can refuse the batch
 * before applying any of it.
 */
export function assertSafePatches(delta: unknown): asserts delta is Patch[] {
  if (!Array.isArray(delta)) throw new UnsafePatchError('Patch delta must be an array');
  for (let index = 0; index < delta.length; index += 1) {
    assertSafePatch(delta[index], index);
  }
}

function assertSafePatch(patch: unknown, index: number): void {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new UnsafePatchError(`Patch ${index} must be an object`);
  }
  const { op, path } = patch as { op?: unknown; path?: unknown };
  if (typeof op !== 'string' || !PATCH_OPS.has(op)) {
    throw new UnsafePatchError(`Patch ${index} has unsupported op ${describe(op)}`);
  }
  if (!Array.isArray(path)) throw new UnsafePatchError(`Patch ${index} path must be an array`);
  const last = path.length - 1;
  for (let position = 0; position < path.length; position += 1) {
    const segment: unknown = path[position];
    if (typeof segment === 'number') continue;
    if (typeof segment !== 'string') {
      throw new UnsafePatchError(
        `Patch ${index} path segment ${position} must be a string or number`
      );
    }
    if (segment === '__proto__' || (segment === 'constructor' && position < last)) {
      throw new UnsafePatchError(
        `Patch ${index} path segment ${position} '${segment}' is not allowed`
      );
    }
  }
  if (op !== 'remove' && hasOwnProtoKey((patch as { value?: unknown }).value)) {
    throw new UnsafePatchError(`Patch ${index} value contains a '__proto__' key`);
  }
}

/** True when `value` or any object nested in it has an own `__proto__` property. */
export function hasOwnProtoKey(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const pending: object[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const node = pending.pop() as object;
    if (seen.has(node) || ArrayBuffer.isView(node)) continue;
    seen.add(node);
    if (Object.hasOwn(node, '__proto__')) return true;
    for (const child of Object.values(node)) {
      if (typeof child === 'object' && child !== null) pending.push(child);
    }
  }
  return false;
}

function describe(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : typeof value;
}
