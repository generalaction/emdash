import fc from 'fast-check';
import { applyPatches, enablePatches } from 'immer';
import { autorun } from 'mobx';
import { describe, it } from 'vitest';
import { createReactiveMobxStore, createImmutableMobxStore } from '../mobx/mobx-store';
import { createPlainStore, type StateStore } from '../replica/store';
import type { Patch } from './immer-setup';
import { applyPatchesSafely } from './patch-safety';

/**
 * Laws of applying live-state patches from an untrusted peer (`applyPatchesSafely` and the three
 * replica stores built on it), for every JSON base and every batch of add/replace/remove patches
 * whose keys include `__proto__` and `constructor`:
 *
 * 1. No pollution: `Object.prototype` and `Array.prototype` are never changed.
 * 2. Keys are data: the result equals what Immer produces when every `__proto__` and `constructor`
 *    key (in the base, the paths and the values) is first renamed to an inert key, and renamed
 *    back. A batch is accepted exactly when the renamed batch is, except that an array index past
 *    the end is refused (documented) where Immer clamps it.
 * 3. Stores agree: the plain, immutable-MobX and reactive-MobX stores all accept or all refuse a
 *    batch, and end in the same state; a refused batch leaves the reactive store unchanged and
 *    re-runs no autorun that read it (it never touched an observable, not even to undo a write);
 *    and each store's serialize() equals the state it holds, own `__proto__` keys included.
 *
 * Not covered: aliasing through `serialize()`. The plain store returns its own data by design
 * (callers copy), so a reactive store whose `serialize()` returned the observable itself passes.
 *
 * Guards:
 * - e5c4ce62a7 refuse prototype-polluting patches and diff keys (a remote host could pollute
 *   prototypes in the desktop)
 * - 7d8103d137 keep __proto__ keys as data (a file or env var named __proto__ forced a resync on
 *   every update)
 * - f51941a0e4 validate reactive MobX batches before touching observables (observers saw a refused
 *   batch's partial writes)
 * - 6d487a071b accept a MobX batch that inserts one object at two paths (wrongly refused)
 */

enablePatches();

const KEYS = ['a', 'b', '__proto__', 'constructor'] as const;
/** A literal `{ __proto__: … }` would set a prototype, so build the map with own keys. */
const INERT = new Map([
  ['__proto__', 'p_r_o_t_o'],
  ['constructor', 'c_o_n_s'],
]);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A plain object with own data properties, `__proto__` included. */
function record(entries: Array<[string, Json]>): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(out, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out;
}

const json: fc.Arbitrary<Json> = fc.letrec<{ value: Json }>((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.oneof(fc.constant(null), fc.integer({ min: 0, max: 9 }), fc.constantFrom('x', 'y')),
    fc.array(tie('value'), { maxLength: 3 }),
    fc
      .uniqueArray(fc.tuple(fc.constantFrom(...KEYS), tie('value')), {
        maxLength: 3,
        selector: ([key]) => key,
      })
      .map(record)
  ),
})).value;

/** Biased toward the reserved keys: a path through one is where pollution would happen. */
const segment = fc.oneof(
  { arbitrary: fc.constantFrom('__proto__', 'constructor'), weight: 3 },
  { arbitrary: fc.constantFrom('a', 'b'), weight: 2 },
  { arbitrary: fc.integer({ min: 0, max: 2 }), weight: 1 }
);
const patch: fc.Arbitrary<Patch> = fc.oneof(
  fc.record({
    op: fc.constantFrom('add' as const, 'replace' as const),
    path: fc.array(segment, { minLength: 1, maxLength: 3 }),
    value: json,
  }),
  fc.record({
    op: fc.constant('remove' as const),
    path: fc.array(segment, { minLength: 1, maxLength: 3 }),
  })
);
/** Base objects keep the paths short and likely to exist. */
const base = fc
  .uniqueArray(fc.tuple(fc.constantFrom(...KEYS), json), { maxLength: 4, selector: ([key]) => key })
  .map(record);

/** Every path into `value`, plus one index past the end of each array. */
function pathsOf(
  value: unknown,
  prefix: Array<string | number> = []
): Array<Array<string | number>> {
  if (Array.isArray(value)) {
    return [
      ...value.flatMap((item, index) => [[...prefix, index], ...pathsOf(item, [...prefix, index])]),
      [...prefix, value.length],
    ];
  }
  if (typeof value !== 'object' || value === null) return [];
  return Object.keys(value).flatMap((key) => [
    [...prefix, key],
    ...pathsOf((value as Record<string, unknown>)[key], [...prefix, key]),
  ]);
}

/** A base with a batch mixing random patches and patches at paths that exist in the base. */
const baseAndBatch = base.chain((start) => {
  const paths = pathsOf(start);
  const existing: fc.Arbitrary<Patch> =
    paths.length === 0
      ? patch
      : fc.oneof(
          fc.record({
            op: fc.constantFrom('add' as const, 'replace' as const),
            path: fc.constantFrom(...paths),
            value: json,
          }),
          fc.record({ op: fc.constant('remove' as const), path: fc.constantFrom(...paths) })
        );
  return fc.tuple(
    fc.constant(start),
    fc.array(fc.oneof(patch, existing), { minLength: 1, maxLength: 3 })
  );
});

function rename(value: unknown, names: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((item) => rename(item, names));
  if (typeof value !== 'object' || value === null) return value;
  return record(
    Object.keys(value).map((key) => [
      names.get(key) ?? key,
      rename((value as Record<string, unknown>)[key], names) as Json,
    ])
  );
}

function renamePatches(patches: Patch[], names: Map<string, string>): Patch[] {
  return patches.map((item) => ({
    ...item,
    path: item.path.map((part) => (typeof part === 'string' ? (names.get(part) ?? part) : part)),
    ...('value' in item ? { value: rename(item.value, names) } : {}),
  }));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value) ?? 'undefined';
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
    .join(',')}}`;
}

/**
 * True when some patch of the batch, applied in order (on the renamed data, with Immer), addresses
 * an array element by a segment that is not a canonical index (`0`, `7`, `"12"`; not `"a"`,
 * `"01"` or `"__proto__"`), or past the end: an `add` index greater than the length, or a
 * `replace`/`remove` index at or past it. Those are the refusals `applyPatchesSafely` documents
 * beyond Immer's.
 */
function hasInvalidArrayLeaf(start: unknown, patches: Patch[]): boolean {
  let state = rename(start, INERT);
  for (const item of renamePatches(patches, INERT)) {
    const parent = item.path
      .slice(0, -1)
      .reduce<unknown>(
        (node, part) =>
          typeof node === 'object' && node !== null
            ? (node as Record<string | number, unknown>)[part]
            : undefined,
        state
      );
    const last = item.path.at(-1);
    if (Array.isArray(parent) && !(last === '-' && item.op === 'add')) {
      const position =
        typeof last === 'number'
          ? Number.isSafeInteger(last) && last >= 0 && !Object.is(last, -0)
            ? last
            : undefined
          : /^(?:0|[1-9]\d*)$/.test(String(last))
            ? Number(last)
            : undefined;
      if (position === undefined) return true;
      const limit = item.op === 'add' ? parent.length : parent.length - 1;
      if (position > limit) return true;
    }
    try {
      state = applyPatches(state as Record<string, unknown>, [item]);
    } catch {
      return false;
    }
  }
  return false;
}

function attempt<T>(run: () => T): { ok: true; value: T } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: run() };
  } catch (error) {
    return { ok: false, error };
  }
}

function prototypesUntouched(): void {
  const objectKeys = Object.getOwnPropertyNames(Object.prototype).length;
  if (objectKeys !== OBJECT_PROTO_KEYS || ARRAY_PROTO_KEYS !== arrayProtoKeys()) {
    throw new Error('a prototype was changed');
  }
  if (({} as Record<string, unknown>)['x'] !== undefined) throw new Error('Object.prototype.x');
}
const OBJECT_PROTO_KEYS = Object.getOwnPropertyNames(Object.prototype).length;
const arrayProtoKeys = (): number => Object.getOwnPropertyNames(Array.prototype).length;
const ARRAY_PROTO_KEYS = arrayProtoKeys();

describe('live-state patch laws', () => {
  it('applyPatchesSafely: no pollution, and reserved keys behave as ordinary data', () => {
    fc.assert(
      fc.property(baseAndBatch, ([start, patches]) => {
        const safe = attempt(() => applyPatchesSafely(structuredClone(start), patches));
        prototypesUntouched();
        const oracle = attempt(() =>
          applyPatches(
            rename(start, INERT) as Record<string, unknown>,
            renamePatches(patches, INERT)
          )
        );
        prototypesUntouched();
        // Stricter than Immer by design: an array element addressed by something other than a
        // canonical index, or past the end, is refused rather than clamped or set as a property.
        // Excused only when the batch really has such a leaf, judged from the actual arrays.
        const strictIndex = !safe.ok && oracle.ok && hasInvalidArrayLeaf(start, patches);
        if (safe.ok !== oracle.ok && !strictIndex) {
          throw new Error(
            `safe ${safe.ok ? 'accepted' : `refused (${String(safe.error)})`}, renamed Immer ${
              oracle.ok ? 'accepted' : `refused (${String(oracle.error)})`
            }`
          );
        }
        if (safe.ok && oracle.ok) {
          const got = canonical(rename(safe.value, INERT));
          const want = canonical(oracle.value);
          if (got !== want) throw new Error(`got ${got}, want ${want}`);
        }
      })
    );
  });

  it('plain, immutable-MobX and reactive-MobX stores agree; a refused batch is invisible', () => {
    fc.assert(fc.property(base, batches, storesAgree));
  });

  it('the same for batches that insert one object at two paths and edit under both', () => {
    fc.assert(fc.property(base, aliasedBatches, storesAgree));
  });
});

/** Some later patches insert the very value an earlier one inserted (a local producer's batch). */
const batches = fc
  .tuple(fc.array(patch, { minLength: 1, maxLength: 3 }), fc.array(fc.nat(2), { maxLength: 3 }))
  .map(([patches, shares]) =>
    patches.map((item, index) => {
      const from = patches[shares[index] ?? index];
      return from && 'value' in from && 'value' in item && (shares[index] ?? index) < index
        ? { ...item, value: from.value }
        : item;
    })
  );

/**
 * Inserts one object at two paths, then edits under both: an edit under one path must not be
 * seen under the other while the batch is validated.
 */
const aliasedBatches = fc
  .tuple(
    fc.uniqueArray(fc.constantFrom(...KEYS), { minLength: 2, maxLength: 2 }),
    fc.constantFrom(...KEYS),
    fc.array(json, { minLength: 1, maxLength: 3 }),
    fc.oneof(
      fc.record({ kind: fc.constant('key' as const) }),
      fc.record({ kind: fc.constant('index' as const), at: fc.nat(2) })
    ),
    fc.boolean(),
    json
  )
  .map(([[first, second], key, items, edit, swap, value]): Patch[] => {
    const shared = record([[key, items]]);
    const [edited, other] = swap ? [second!, first!] : [first!, second!];
    // Remove something under one path, then write where it was under the other.
    const at = edit.kind === 'index' ? Math.min(edit.at, items.length - 1) : undefined;
    const removed = at === undefined ? [edited, key] : [edited, key, at];
    const written = at === undefined ? [other, key] : [other, key, at];
    return [
      { op: 'add', path: [first!], value: shared },
      { op: 'add', path: [second!], value: shared },
      { op: 'remove', path: removed },
      { op: 'replace', path: written, value },
    ];
  });

const STORES: Array<[string, () => StateStore<unknown>]> = [
  ['plain', createPlainStore],
  ['immutable-mobx', createImmutableMobxStore],
  ['reactive-mobx', createReactiveMobxStore],
];

function storesAgree(start: Record<string, Json>, batch: Patch[]): void {
  const results = STORES.map(([name, create]) => {
    const store = create();
    store.reset(structuredClone(start));
    // Not toJS(): it drops an own `__proto__` key the store does keep.
    const current = (): unknown => store.current();
    // autorun, not reaction(() => canonical(...)): an observable written and then restored inside
    // one action still re-runs an autorun that read it, so a refused batch that touched the
    // store and undid its writes is caught even though the value compares equal afterwards.
    let runs = 0;
    const dispose = autorun(() => {
      canonical(current());
      runs += 1;
    });
    const before = canonical(current());
    const runsBefore = runs;
    // structuredClone keeps values shared between the batch's patches shared.
    const outcome = attempt(() => store.apply(structuredClone(batch)));
    const after = canonical(current());
    dispose();
    if (!outcome.ok && (after !== before || runs !== runsBefore)) {
      throw new Error(`${name}: a refused batch changed the state or re-ran an autorun`);
    }
    // serialize() hands out plain data with the same own keys, `__proto__` included.
    const serialized = canonical(store.serialize());
    if (serialized !== after) {
      throw new Error(`${name}: serialize() gives ${serialized}, the store holds ${after}`);
    }
    return { name, ok: outcome.ok, state: after };
  });
  const [first, ...rest] = results;
  for (const other of rest) {
    if (other.ok !== first!.ok || other.state !== first!.state) {
      throw new Error(
        `${first!.name} ${first!.ok ? 'accepted' : 'refused'} -> ${first!.state}; ${other.name} ${
          other.ok ? 'accepted' : 'refused'
        } -> ${other.state}`
      );
    }
  }
}
