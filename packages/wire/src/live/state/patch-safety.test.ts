import { applyPatches } from 'immer';
import { afterEach, describe, expect, it } from 'vitest';
import { produceWithPatches, type Patch } from './immer-setup';
import {
  applyPatchesSafely,
  assertPatchShape,
  clonePlainData,
  UnsafePatchError,
} from './patch-safety';

const proto = Object.prototype as Record<string, unknown>;
afterEach(() => {
  delete proto.polluted;
  delete proto.isAdmin;
});

/** Raw JSON, as the stream transport delivers it: `"__proto__"` becomes an own key. */
const json = <T = unknown>(text: string): T => JSON.parse(text) as T;

describe('assertPatchShape', () => {
  it.each([
    ['a non-array delta', '{"op":"add","path":["a"],"value":1}'],
    ['a non-object patch', '[1]'],
    ['an unknown op', '[{"op":"move","path":["a"]}]'],
    ['a missing path', '[{"op":"add","value":1}]'],
    ['a non-string segment', '[{"op":"add","path":[{"a":1}],"value":1}]'],
    ['a root remove', '[{"op":"remove","path":[]}]'],
  ])('rejects %s', (_label, text) => {
    expect(() => assertPatchShape(json(text))).toThrow(UnsafePatchError);
  });

  it('accepts any key name, including __proto__, as a path segment', () => {
    expect(() =>
      assertPatchShape(json('[{"op":"add","path":["__proto__","constructor",0,"-"],"value":1}]'))
    ).not.toThrow();
  });
});

describe('applyPatchesSafely', () => {
  type State = { files: Record<string, unknown>; list: unknown[]; nested: { a: { b: number } } };
  const base = (): State => ({
    files: { a: { size: 1 }, prototype: { size: 2 } },
    list: [{ id: 1 }, { id: 2 }, { id: 3 }],
    nested: { a: { b: 1 } },
  });

  it('matches Immer for Immer-generated patches, including keys named like prototype members', () => {
    const mutators: Array<(draft: State) => void> = [
      (draft) => {
        const files: Record<string, unknown> = draft.files;
        for (const key of ['constructor', 'hasOwnProperty', 'toString', 'valueOf']) {
          files[key] = { size: key.length };
        }
      },
      (draft) => {
        (draft.files.prototype as { size: number }).size = 5;
        delete draft.files.a;
      },
      (draft) => {
        draft.list.splice(1, 1);
        draft.list.push({ id: 4 }, { id: 5 });
        (draft.list[0] as { id: number }).id = 0;
      },
      (draft) => {
        draft.list.length = 1;
        draft.nested.a.b = 2;
      },
      () => ({ files: {}, list: [], nested: { a: { b: 9 } } }) as never,
    ];
    let immer = base();
    let safe = base();
    for (const mutate of mutators) {
      const [next, patches] = produceWithPatches(immer, mutate);
      safe = applyPatchesSafely(safe, patches);
      immer = applyPatches(immer, patches) as State;
      expect(safe).toEqual(immer);
      immer = next as State;
      expect(safe).toEqual(immer);
    }
  });

  it('round-trips a map with a literal __proto__ key as data: create, update twice, remove', () => {
    let state = { env: { A: '1' } } as Record<string, Record<string, unknown>>;
    const steps = [
      '[{"op":"add","path":["env","__proto__"],"value":{"polluted":"yes"}}]',
      '[{"op":"replace","path":["env","__proto__","polluted"],"value":"again"}]',
      '[{"op":"replace","path":["env"],"value":{"A":"2","__proto__":{"isAdmin":true}}}]',
      '[{"op":"remove","path":["env","__proto__"]}]',
    ];
    const seen: unknown[] = [];
    for (const step of steps) {
      state = applyPatchesSafely(state, json<Patch[]>(step));
      seen.push(Object.getOwnPropertyDescriptor(state.env, '__proto__')?.value);
      expect(Object.getPrototypeOf(state.env)).toBe(Object.prototype);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    }
    expect(seen).toEqual([
      { polluted: 'yes' },
      { polluted: 'again' },
      { isAdmin: true },
      undefined,
    ]);
    expect(state.env).toEqual({ A: '2' });
    expect(Object.keys(state.env)).toEqual(['A']);
  });

  it('keeps an inserted object with an own __proto__ key as data, with a normal prototype', () => {
    const next = applyPatchesSafely(
      { tasks: {} as Record<string, Record<string, unknown>> },
      json<Patch[]>(
        '[{"op":"add","path":["tasks","t1"],"value":{"id":"t1","__proto__":{"isAdmin":true}}}]'
      )
    );
    const task = next.tasks.t1!;
    expect(task.isAdmin).toBeUndefined();
    expect(Object.getPrototypeOf(task)).toBe(Object.prototype);
    expect(Object.keys(task)).toEqual(['id', '__proto__']);
  });

  it.each([
    [
      'a __proto__ parent the data does not own',
      '[{"op":"add","path":["__proto__","polluted"],"value":"yes"}]',
    ],
    [
      'a constructor.prototype traversal',
      '[{"op":"add","path":["tasks","constructor","prototype","polluted"],"value":"yes"}]',
    ],
    ['an inherited method as a parent', '[{"op":"add","path":["tasks","toString","x"],"value":1}]'],
    ['a missing parent', '[{"op":"add","path":["missing","x"],"value":1}]'],
    ['a primitive parent', '[{"op":"add","path":["count","x"],"value":1}]'],
    ['an array length write', '[{"op":"replace","path":["list","length"],"value":0}]'],
    ['an out-of-range index', '[{"op":"replace","path":["list",5],"value":0}]'],
    ['a fractional index', '[{"op":"add","path":["list","0.5"],"value":0}]'],
    ['an append outside add', '[{"op":"replace","path":["list","-"],"value":0}]'],
  ])('refuses %s atomically, without polluting', (_label, text) => {
    const original = { count: 1, tasks: {}, list: [1, 2] };
    const patches = [{ op: 'replace', path: ['count'], value: 2 }, ...json<Patch[]>(text)];
    expect(() => applyPatchesSafely(original, patches as Patch[])).toThrow(UnsafePatchError);
    expect(original).toEqual({ count: 1, tasks: {}, list: [1, 2] });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses writes into containers that are not plain objects or arrays', () => {
    expect(() =>
      applyPatchesSafely({ when: new Date(0) }, [{ op: 'add', path: ['when', 'x'], value: 1 }])
    ).toThrow(UnsafePatchError);
  });

  it('treats removing a key the object does not own as a no-op', () => {
    const original = { files: { a: 1 } };
    const next = applyPatchesSafely(original, [{ op: 'remove', path: ['files', 'constructor'] }]);
    expect(next).toBe(original);
  });

  it('shares untouched subtrees, keeps patch values and never mutates them', () => {
    const original = { left: { n: 1 }, right: { n: 2 } };
    const value = { n: 3, inner: { m: 1 } };
    const next = applyPatchesSafely(original, [
      { op: 'replace', path: ['right'], value },
      // A later patch in the same batch writes into the inserted value: it is copied first.
      { op: 'replace', path: ['right', 'inner', 'm'], value: 2 },
    ]);
    expect(next.left).toBe(original.left);
    expect(next.right).toEqual({ n: 3, inner: { m: 2 } });
    expect(value).toEqual({ n: 3, inner: { m: 1 } });
    expect(original.right).toEqual({ n: 2 });

    const kept = { n: 4 };
    const after = applyPatchesSafely(original, [{ op: 'replace', path: ['right'], value: kept }]);
    expect(after.right).toBe(kept);
  });

  it('handles array holes exactly as Immer does', () => {
    const sparse = () => {
      const list: unknown[] = [0, 'y', 'z', 3];
      Reflect.deleteProperty(list, 2);
      return { list };
    };
    const cases: Patch[][] = [
      // A splice on an array from the base state: Immer turns moved holes into `undefined`.
      [{ op: 'remove', path: ['list', 1] }],
      [{ op: 'add', path: ['list', 0], value: 'a' }],
      // A splice on an array inserted earlier in the batch keeps its holes.
      [
        { op: 'add', path: ['other'], value: sparse().list },
        { op: 'remove', path: ['other', 1] },
      ],
    ];
    for (const patches of cases) {
      const expected = applyPatches(sparse(), patches) as Record<string, unknown[]>;
      const actual = applyPatchesSafely(sparse() as Record<string, unknown[]>, patches);
      for (const key of Object.keys(expected)) {
        const want = expected[key]!;
        const got = actual[key]!;
        expect(got.length).toBe(want.length);
        for (let i = 0; i < want.length; i += 1) {
          expect([i in got, got[i]]).toEqual([i in want, want[i]]);
        }
      }
    }
  });

  it.each(['', ' ', '01', '1e0', '-0', '0x1', '1.0', '+1', -0, -1, 1.5])(
    'refuses the non-canonical array index %j',
    (segment) => {
      const original = { list: ['a', 'b'] };
      for (const op of ['replace', 'add', 'remove'] as const) {
        expect(() =>
          applyPatchesSafely(original, [{ op, path: ['list', segment], value: 'x' }])
        ).toThrow(UnsafePatchError);
      }
      expect(() =>
        applyPatchesSafely({ list: [{ a: 1 }] }, [
          { op: 'replace', path: ['list', segment, 'a'], value: 2 },
        ])
      ).toThrow(UnsafePatchError);
    }
  );

  it('accepts canonical array indexes given as numbers or strings', () => {
    const next = applyPatchesSafely({ list: ['a', 'b'] }, [
      { op: 'replace', path: ['list', 0], value: 'x' },
      { op: 'replace', path: ['list', '1'], value: 'y' },
      { op: 'add', path: ['list', '2'], value: 'z' },
    ]);
    expect(next.list).toEqual(['x', 'y', 'z']);
  });

  it('reads own accessor properties by value when traversing and copying', () => {
    const base = {
      get settings() {
        return { theme: 'dark' };
      },
      other: 1,
    };
    const next = applyPatchesSafely(base as Record<string, unknown>, [
      { op: 'replace', path: ['other'], value: 2 },
    ]);
    expect(next.settings).toEqual({ theme: 'dark' });
    expect(() =>
      applyPatchesSafely(base as Record<string, unknown>, [
        { op: 'replace', path: ['settings', 'theme'], value: 'light' },
      ])
    ).not.toThrow();
  });

  it('freezes what it created outside production, like Immer', () => {
    const next = applyPatchesSafely<Record<string, unknown>>({ a: { b: 1 } }, [
      { op: 'add', path: ['c'], value: { d: [1] } },
    ]);
    expect(Object.isFrozen(next)).toBe(true);
    expect(Object.isFrozen((next.c as { d: number[] }).d)).toBe(true);
  });
});

describe('clonePlainData', () => {
  it('keeps __proto__ keys as own data, array holes and null prototypes', () => {
    const source = JSON.parse('{"a":{"__proto__":{"isAdmin":true}},"list":[1,2,3]}');
    Reflect.deleteProperty(source.list, 1);
    // Null prototype: plain assignment creates own keys, even `__proto__`.
    const dict = Object.create(null) as Record<string, unknown>;
    const protoKey: string = '__proto__';
    const ctorKey: string = 'constructor';
    dict[protoKey] = { x: 1 };
    dict[ctorKey] = 'c';
    source.dict = dict;

    const copy = clonePlainData(source);

    expect(copy).not.toBe(source);
    expect(Object.keys(copy.a)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(copy.a)).toBe(Object.prototype);
    expect(copy.a.isAdmin).toBeUndefined();
    expect(copy.list).toHaveLength(3);
    expect(1 in copy.list).toBe(false);
    expect(Object.getPrototypeOf(copy.dict)).toBeNull();
    expect(Object.keys(copy.dict)).toEqual(['__proto__', 'constructor']);
    expect(copy.dict[protoKey]).toEqual({ x: 1 });
    expect(copy.dict[protoKey]).not.toBe(dict[protoKey]);
  });

  it('copies non-plain values with structuredClone and terminates on cycles', () => {
    const when = new Date(1);
    expect(clonePlainData({ when }).when).toEqual(when);
    expect(clonePlainData({ when }).when).not.toBe(when);

    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const copy = clonePlainData(cyclic);
    expect(copy).not.toBe(cyclic);
    expect(copy.self).toBe(copy);
  });
});
