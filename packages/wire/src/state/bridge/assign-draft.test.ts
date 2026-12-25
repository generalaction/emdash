import { afterEach, describe, expect, it } from 'vitest';
import { produceWithPatches, type Patch } from '../../live/state/immer-setup';
import { cell, peek } from '../core';
import { assignDraft } from './assign-draft';
import { publishStructural } from './publish-structural';

const UNCHANGED = Symbol('unchanged');

/** The pre-optimization algorithm: always descends through the draft. */
function referenceAssign<T>(draft: T, next: T): T | void {
  if (!isObjectLike(draft) || !isObjectLike(next)) return structuredClone(next);
  if (Array.isArray(draft) || Array.isArray(next)) {
    if (!Array.isArray(draft) || !Array.isArray(next)) return structuredClone(next);
    draft.length = next.length;
    for (let index = 0; index < next.length; index += 1) {
      const replacement = index in draft ? referenceValue(draft[index], next[index]) : next[index];
      if (replacement !== UNCHANGED) draft[index] = replacement;
    }
    return;
  }
  const draftRecord = draft as Record<string, unknown>;
  const nextRecord = next as Record<string, unknown>;
  for (const key of Object.keys(draftRecord)) {
    if (!(key in nextRecord)) delete draftRecord[key];
  }
  for (const [key, incoming] of Object.entries(nextRecord)) {
    const replacement = Object.hasOwn(draftRecord, key)
      ? referenceValue(draftRecord[key], incoming)
      : incoming;
    if (replacement !== UNCHANGED) draftRecord[key] = replacement;
  }
}

function referenceValue(current: unknown, incoming: unknown): unknown {
  if (Object.is(current, incoming)) return UNCHANGED;
  if (isObjectLike(current) && isObjectLike(incoming)) {
    const replacement = referenceAssign(current, incoming);
    return replacement === undefined ? UNCHANGED : replacement;
  }
  return incoming;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function patchesFor<T extends object>(
  base: T,
  next: T,
  assign: (draft: T, next: T) => T | void
): { value: T; patches: Patch[] } {
  const [value, patches] = produceWithPatches(base, (draft) => assign(draft as T, next) as never);
  return { value: value as T, patches };
}

type Entry = { name: string; size: number; children: string[]; meta?: { tag: string } };
type Model = { root: string; entries: Record<string, Entry> };

function model(): Model {
  return {
    root: '/repo',
    entries: {
      a: { name: 'a', size: 1, children: [] },
      b: { name: 'b', size: 2, children: ['b/x', 'b/y'], meta: { tag: 'one' } },
      c: { name: 'c', size: 3, children: [] },
    },
  };
}

describe('assignDraft', () => {
  const cases: Array<[string, (next: Model) => void]> = [
    ['no change', () => {}],
    ['a primitive field', (next) => (next.entries.a = { ...next.entries.a, size: 10 })],
    ['an added entry', (next) => (next.entries.d = { name: 'd', size: 4, children: [] })],
    ['a removed entry', (next) => delete next.entries.c],
    [
      'a grown array',
      (next) => (next.entries.b = { ...next.entries.b, children: ['b/x', 'b/y', 'b/z'] }),
    ],
    ['a shrunk array', (next) => (next.entries.b = { ...next.entries.b, children: ['b/y'] })],
    ['a nested object', (next) => (next.entries.b = { ...next.entries.b, meta: { tag: 'two' } })],
    [
      'a dropped optional field',
      (next) => {
        const { meta: _meta, ...rest } = next.entries.b;
        next.entries.b = rest;
      },
    ],
    ['a top-level field', (next) => (next.root = '/other')],
    [
      'entries keyed by Object.prototype names',
      (next) => {
        for (const name of ['constructor', 'prototype', 'toString', 'hasOwnProperty', 'valueOf']) {
          next.entries[name] = { name, size: 1, children: [] };
        }
      },
    ],
  ];

  it.each(cases)('produces the same patches as a full descent for %s', (_name, change) => {
    const base = model();
    const next = { ...base, entries: { ...base.entries } };
    change(next);
    const optimized = patchesFor(base, next, assignDraft);
    const reference = patchesFor(base, next, referenceAssign);
    expect(optimized.patches).toEqual(reference.patches);
    expect(optimized.value).toEqual(next);
  });

  it('produces no patches for rebuilt but structurally identical members', () => {
    const base = model();
    const rebuilt: Model = structuredClone(base);
    const { value, patches } = patchesFor(base, rebuilt, assignDraft);
    expect(patches).toEqual([]);
    expect(value).toBe(base);
  });

  it('keeps unchanged members by identity when a sibling changes', () => {
    const base = model();
    const next = { ...base, entries: { ...base.entries, a: { ...base.entries.a, size: 5 } } };
    const { value } = patchesFor(base, next, assignDraft);
    expect(value.entries.b).toBe(base.entries.b);
    expect(value.entries.c).toBe(base.entries.c);
    expect(value.entries.a).toEqual({ name: 'a', size: 5, children: [] });
  });

  it('produces the same patches as a full descent when entries keyed constructor change', () => {
    const base = model();
    const ctor: string = 'constructor';
    base.entries[ctor] = { name: 'constructor', size: 1, children: [] };
    base.entries.prototype = { name: 'prototype', size: 1, children: ['p'] };
    const next = structuredClone(base);
    next.entries[ctor] = { name: 'constructor', size: 2, children: ['x'] };
    next.entries.prototype = { name: 'prototype', size: 1, children: ['p'], meta: { tag: 'p' } };
    const optimized = patchesFor(base, next, assignDraft);
    const reference = patchesFor(base, next, referenceAssign);
    expect(optimized.patches).toEqual(reference.patches);
    expect(optimized.value).toEqual(next);
    expect(Object.hasOwn(optimized.value.entries, 'constructor')).toBe(true);
  });

  it.each<[string, object, object]>([
    ['clears a primitive', { a: 1, b: 2 }, { a: undefined, b: 2 }],
    ['clears an object', { env: { TOKEN: 'x' } }, { env: undefined }],
    ['adds an own key', { a: 1 }, { a: 1, b: undefined }],
    ['clears an array element', { list: [1, 2] }, { list: [undefined, 2] }],
    ['grows an array', { list: [1] }, { list: [1, undefined] }],
    ['clears a field of an array element', { list: [{ a: 1 }] }, { list: [{ a: undefined }] }],
  ])('writes an incoming undefined that %s', (_name, base, next) => {
    const optimized = patchesFor(base, next, assignDraft);
    expect(optimized.value).toStrictEqual(next);
    expect(optimized.patches).toHaveLength(1);
    expect(optimized.patches).toEqual(patchesFor(base, next, referenceAssign).patches);
    expect(patchesFor(optimized.value, structuredClone(next), assignDraft).patches).toEqual([]);
  });

  it('assigns into plain objects outside an Immer draft', () => {
    const target = { a: 1, b: { c: 2 } };
    assignDraft(target, { a: 1, b: { c: 3 } });
    expect(target).toEqual({ a: 1, b: { c: 3 } });
  });
});

describe('assignDraft with an own __proto__ key', () => {
  const proto = Object.prototype as Record<string, unknown>;
  afterEach(() => {
    delete proto.polluted;
  });

  // `JSON.parse` is how such keys arrive: from provider config files and from Wire peers.
  const withProto = (json: string) => JSON.parse(json) as Record<string, unknown>;

  it('does not pollute Object.prototype when next adds the key', () => {
    const base = { env: { A: '1' } };
    const next = withProto('{"env":{"A":"2","__proto__":{"polluted":"yes"}}}');
    const { value, patches } = patchesFor(base, next as typeof base, assignDraft);

    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // The containing object is replaced whole, keeping the key as inert own data.
    expect(patches).toEqual([{ op: 'replace', path: ['env'], value: next.env }]);
    expect(Object.hasOwn(value.env, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(value.env)).toBe(Object.prototype);
    expect(value.env).toStrictEqual(next.env);
  });

  it('replaces the root when next itself carries the key', () => {
    const base = { a: 1 };
    const next = withProto('{"a":1,"__proto__":{"polluted":"yes"}}');
    const { value } = patchesFor(base, next as typeof base, assignDraft);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(value).toStrictEqual(next);
  });

  it('drops the key cleanly when the base had it and next does not', () => {
    const base = withProto('{"env":{"A":"1","__proto__":{"x":1}}}') as {
      env: Record<string, unknown>;
    };
    const next = { env: { A: '1' } };
    const { value, patches } = patchesFor(base, next, assignDraft);
    expect(patches).toEqual([{ op: 'replace', path: ['env'], value: { A: '1' } }]);
    expect(value).toStrictEqual(next);
  });

  it('keeps diffing unaffected siblings normally', () => {
    const base = {
      servers: [
        { name: 'a', env: { A: '1' } },
        { name: 'b', env: { B: '1' } },
      ],
    };
    const next = {
      servers: [
        { name: 'a', env: withProto('{"A":"1","__proto__":{"polluted":"yes"}}') },
        { name: 'b', env: { B: '2' } },
      ],
    };
    const { patches } = patchesFor(base, next as typeof base, assignDraft);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(patches).toEqual([
      { op: 'replace', path: ['servers', 0, 'env'], value: next.servers[0]?.env },
      { op: 'replace', path: ['servers', 1, 'env', 'B'], value: '2' },
    ]);
  });

  it('does not pollute through publishStructural', () => {
    const model = cell([{ name: 'srv', env: { A: '1' } as Record<string, string> }]);
    publishStructural(model, [
      { name: 'srv', env: withProto('{"A":"2","__proto__":{"polluted":"yes"}}') as never },
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(peek(model)[0]?.env ?? {})).toEqual(['A', '__proto__']);
  });
});
