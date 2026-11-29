import { autorun, comparer, observe as observeChanges, reaction, Reaction, toJS } from 'mobx';
import { afterEach, describe, expect, it } from 'vitest';
import { produceWithPatches, type Patch } from '../state/immer-setup';
import { UnsafePatchError } from '../state/patch-safety';
import { createMobxLogStore } from './mobx-log-store';
import { createImmutableMobxStore, createReactiveMobxStore } from './mobx-store';

describe('createImmutableMobxStore', () => {
  it('tracks reset and patch updates through MobX reactions', () => {
    const store = createImmutableMobxStore<{ count: number }>();
    store.reset({ count: 1 });

    const seen: number[] = [];
    const dispose = reaction(
      () => store.current().count,
      (count) => seen.push(count),
      { fireImmediately: true }
    );

    store.apply([{ op: 'replace', path: ['count'], value: 2 }]);

    expect(seen).toEqual([1, 2]);
    expect(store.serialize()).toEqual({ count: 2 });
    dispose();
  });
});

describe('createReactiveMobxStore', () => {
  it('only notifies reactions for touched observable paths', () => {
    const store = createReactiveMobxStore<{ left: { count: number }; right: { count: number } }>();
    store.reset({ left: { count: 1 }, right: { count: 10 } });

    const seen: number[] = [];
    const dispose = reaction(
      () => store.current().left.count,
      (count) => seen.push(count),
      { fireImmediately: true }
    );

    store.apply([{ op: 'replace', path: ['right', 'count'], value: 11 }]);
    store.apply([{ op: 'replace', path: ['left', 'count'], value: 2 }]);

    expect(seen).toEqual([1, 2]);
    expect(store.serialize()).toEqual({ left: { count: 2 }, right: { count: 11 } });
    dispose();
  });

  it('handles root replacement', () => {
    const store = createReactiveMobxStore<{ count: number }>();
    store.reset({ count: 1 });

    store.apply([{ op: 'replace', path: [], value: { count: 2 } }]);

    expect(store.current().count).toBe(2);
    expect(store.serialize()).toEqual({ count: 2 });
  });

  it('applies Immer-generated patches exactly like Immer, including unusual keys', () => {
    type State = { files: Record<string, unknown>; list: unknown[] };
    const base: State = {
      files: { a: { size: 1 }, prototype: { size: 2 } },
      list: [{ id: 1 }, { id: 2 }, { id: 3 }],
    };
    const mutators: Array<(draft: State) => void> = [
      (draft) => {
        // Bracket writes through a string key: these are data keys, not the inherited members.
        const files: Record<string, unknown> = draft.files;
        for (const [key, value] of [
          ['constructor', { size: 3 }],
          ['hasOwnProperty', { size: 4 }],
          ['toString', 'text'],
        ] as const) {
          files[key as string] = value;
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
      },
    ];
    let expected: State = base;
    const store = createReactiveMobxStore<State>();
    store.reset(base);
    for (const mutate of mutators) {
      const [next, patches] = produceWithPatches(expected, mutate);
      expected = next as State;
      store.apply(patches);
      expect(store.serialize()).toEqual(expected);
    }
    expect(Object.hasOwn(store.current().files, 'constructor')).toBe(true);
  });

  describe('crafted patches', () => {
    const proto = Object.prototype as Record<string, unknown>;
    afterEach(() => {
      delete proto.polluted;
    });

    it.each([
      ['__proto__ parent', '[{"op":"add","path":["__proto__","polluted"],"value":"yes"}]'],
      [
        'nested __proto__ parent',
        '[{"op":"replace","path":["tasks","__proto__","polluted"],"value":"yes"}]',
      ],
      [
        'constructor.prototype parent',
        '[{"op":"add","path":["tasks","constructor","prototype","polluted"],"value":"yes"}]',
      ],
    ])('refuses a %s without polluting or changing state', (_label, json) => {
      const store = createReactiveMobxStore<{ tasks: Record<string, unknown>; count: number }>();
      store.reset({ tasks: {}, count: 1 });

      // The safe first patch must not land either: the batch is refused as a whole.
      const patches = [{ op: 'replace', path: ['count'], value: 2 }, ...JSON.parse(json)];
      expect(() => store.apply(patches)).toThrow(UnsafePatchError);

      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getPrototypeOf(store.current().tasks)).toBe(Object.prototype);
      expect(store.serialize()).toEqual({ tasks: {}, count: 1 });
    });

    it('only follows own properties, so inherited names cannot be traversed', () => {
      const store = createReactiveMobxStore<{ tasks: Record<string, unknown> }>();
      store.reset({ tasks: {} });
      expect(() =>
        store.apply([{ op: 'add', path: ['tasks', 'toString', 'x'], value: 1 }])
      ).toThrow(/no own property 'toString'/);
      expect(() =>
        store.apply([{ op: 'add', path: ['tasks', 'prototype', 'x'], value: 1 }])
      ).toThrow(/no own property 'prototype'/);
    });

    it('round-trips a literal __proto__ key as an own observable property', () => {
      const store = createReactiveMobxStore<{ env: Record<string, unknown> }>();
      store.reset({ env: { A: '1' } });
      const seen: unknown[] = [];
      for (const step of [
        '[{"op":"add","path":["env","__proto__"],"value":{"polluted":"yes"}}]',
        '[{"op":"replace","path":["env","__proto__","polluted"],"value":"again"}]',
        '[{"op":"replace","path":["env","__proto__"],"value":{"polluted":"third"}}]',
        '[{"op":"remove","path":["env","__proto__"]}]',
      ]) {
        store.apply(JSON.parse(step));
        const env = store.current().env;
        seen.push(Object.hasOwn(env, '__proto__') ? toJS(env['__proto__']) : undefined);
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
        expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
      }
      expect(seen).toEqual([
        { polluted: 'yes' },
        { polluted: 'again' },
        { polluted: 'third' },
        undefined,
      ]);
      expect(store.serialize()).toEqual({ env: { A: '1' } });
    });

    it('rejects array indexes that are not in range', () => {
      const store = createReactiveMobxStore<{ list: number[] }>();
      store.reset({ list: [1, 2] });
      for (const path of [
        ['list', 'length'],
        ['list', -1],
        ['list', 2],
        ['list', '1.5'],
      ]) {
        expect(() => store.apply([{ op: 'replace', path, value: 0 }])).toThrow(UnsafePatchError);
      }
      store.apply([{ op: 'add', path: ['list', 2], value: 3 }]);
      store.apply([{ op: 'add', path: ['list', '-'], value: 4 }]);
      expect(store.serialize()).toEqual({ list: [1, 2, 3, 4] });
    });

    it('keeps an own __proto__ key in a seeded snapshot as inert data', () => {
      const store = createReactiveMobxStore<Record<string, unknown>>();
      store.reset(JSON.parse('{"env":{"__proto__":{"polluted":"yes"}}}'));
      const env = store.current().env as Record<string, unknown>;
      expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
      expect(env.polluted).toBeUndefined();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });
  });
});

describe('createReactiveMobxStore observers', () => {
  type State = { tasks: Record<string, { title: string }>; list: string[]; count: number };
  const seed = (): State => ({ tasks: { a: { title: 'A' } }, list: ['x', 'y'], count: 0 });

  function observe<V>(
    store: ReturnType<typeof createReactiveMobxStore<State>>,
    read: (s: State) => V
  ) {
    const seen: V[] = [];
    const dispose = reaction(
      () => read(store.current()),
      (next) => seen.push(next),
      {
        equals: comparer.structural,
      }
    );
    return { seen, dispose };
  }

  function seeded() {
    const store = createReactiveMobxStore<State>();
    store.reset(seed());
    return store;
  }

  it('notifies key-set observers when a new key is added and when a key is removed', () => {
    const store = seeded();
    const keys = observe(store, (s) => Object.keys(s.tasks));
    const added = observe(store, (s) => s.tasks.b?.title);
    store.apply([{ op: 'add', path: ['tasks', 'b'], value: { title: 'B' } }]);
    store.apply([{ op: 'remove', path: ['tasks', 'a'] }]);
    expect(keys.seen).toEqual([['a', 'b'], ['b']]);
    expect(added.seen).toEqual(['B']);
    keys.dispose();
    added.dispose();
  });

  it('notifies array observers on add, replace and remove', () => {
    const store = seeded();
    const list = observe(store, (s) => [...s.list]);
    store.apply([{ op: 'add', path: ['list', 1], value: 'm' }]);
    store.apply([{ op: 'add', path: ['list', '-'], value: 'z' }]);
    store.apply([{ op: 'replace', path: ['list', 0], value: 'X' }]);
    store.apply([{ op: 'remove', path: ['list', 2] }]);
    expect(list.seen).toEqual([
      ['x', 'm', 'y'],
      ['x', 'm', 'y', 'z'],
      ['X', 'm', 'y', 'z'],
      ['X', 'm', 'z'],
    ]);
    list.dispose();
  });

  it('notifies observers of a root replace', () => {
    const store = seeded();
    const count = observe(store, (s) => s.count);
    store.apply([{ op: 'replace', path: [], value: { ...seed(), count: 5 } }]);
    expect(count.seen).toEqual([5]);
    count.dispose();
  });

  it('notifies once for a multi-patch batch', () => {
    const store = seeded();
    const snapshot = observe(store, (s) => ({
      count: s.count,
      keys: Object.keys(s.tasks),
      list: [...s.list],
    }));
    store.apply([
      { op: 'replace', path: ['count'], value: 1 },
      { op: 'add', path: ['tasks', 'b'], value: { title: 'B' } },
      { op: 'add', path: ['list', '-'], value: 'z' },
    ]);
    expect(snapshot.seen).toEqual([{ count: 1, keys: ['a', 'b'], list: ['x', 'y', 'z'] }]);
    snapshot.dispose();
  });

  it('refuses a batch before touching anything: no autorun, reaction, Reaction or observe fires', () => {
    const store = seeded();
    const state = store.current();
    const taskA = state.tasks.a;
    let autoruns = 0;
    const disposeAutorun = autorun(() => {
      void state.count;
      void Object.keys(state.tasks).length;
      void state.list.length;
      autoruns += 1;
    });
    const reactions: unknown[] = [];
    const disposeReaction = reaction(
      () => state.count,
      (count) => reactions.push(count)
    );
    let invalidations = 0;
    const tracker = new Reaction('observer', () => {
      invalidations += 1;
    });
    tracker.track(() => {
      void state.count;
      void state.tasks.a?.title;
      void state.list[0];
    });
    const observed: unknown[] = [];
    const disposeObserve = observeChanges(state, (change) => observed.push(change));
    const disposeListObserve = observeChanges(state.list, (change) => observed.push(change));

    expect(() =>
      store.apply([
        { op: 'replace', path: ['count'], value: 1 },
        { op: 'add', path: ['tasks', 'b'], value: { title: 'B' } },
        { op: 'replace', path: ['tasks', 'a'], value: { title: 'replaced' } },
        { op: 'remove', path: ['list', 0] },
        { op: 'add', path: ['missing', 'x'], value: 1 },
      ])
    ).toThrow(UnsafePatchError);

    expect(autoruns).toBe(1);
    expect(reactions).toEqual([]);
    expect(invalidations).toBe(0);
    expect(observed).toEqual([]);
    expect(store.serialize()).toEqual(seed());
    expect(store.current().tasks.a).toBe(taskA);
    disposeAutorun();
    disposeReaction();
    tracker.dispose();
    disposeObserve();
    disposeListObserve();
  });

  it('validates later patches against the effect of earlier ones in the same batch', () => {
    const store = seeded();
    // Through a key and an array element created earlier in the batch: accepted.
    store.apply([
      { op: 'add', path: ['tasks', 'b'], value: { title: 'B' } },
      { op: 'replace', path: ['tasks', 'b', 'title'], value: 'B2' },
      { op: 'add', path: ['list', 0], value: 'first' },
      { op: 'replace', path: ['list', 2], value: 'Y' },
      { op: 'add', path: ['list', 3], value: 'end' },
    ]);
    expect(store.serialize()).toEqual({
      tasks: { a: { title: 'A' }, b: { title: 'B2' } },
      list: ['first', 'x', 'Y', 'end'],
      count: 0,
    });
    // Through a key removed earlier in the batch, or past an array shortened earlier: refused,
    // and nothing applied.
    for (const batch of [
      [
        { op: 'remove', path: ['tasks', 'a'] },
        { op: 'replace', path: ['tasks', 'a', 'title'], value: 'gone' },
      ],
      [
        { op: 'remove', path: ['list', 3] },
        { op: 'replace', path: ['list', 3], value: 'past the end' },
      ],
      [
        { op: 'replace', path: [], value: { tasks: {}, list: [], count: 9 } },
        { op: 'replace', path: ['tasks', 'b', 'title'], value: 'old root' },
      ],
    ] as Patch[][]) {
      const before = store.serialize();
      expect(() => store.apply(batch)).toThrow(UnsafePatchError);
      expect(store.serialize()).toEqual(before);
    }
  });

  it('accepts a batch that inserts one object at two paths and edits under one', () => {
    const store = createReactiveMobxStore<Record<string, unknown>>();
    store.reset({});
    const shared = { list: [1, 2], name: 'x' };
    store.apply([
      { op: 'add', path: ['a'], value: shared },
      { op: 'add', path: ['b'], value: shared },
      { op: 'remove', path: ['a', 'list', 1] },
      { op: 'remove', path: ['a', 'name'] },
      { op: 'replace', path: ['b', 'list', 1], value: 3 },
      { op: 'replace', path: ['b', 'name'], value: 'y' },
    ]);
    expect(store.serialize()).toEqual({ a: { list: [1] }, b: { list: [1, 3], name: 'y' } });
  });

  it('serializes non-plain values as they are, as toJS does', () => {
    const store = createReactiveMobxStore<Record<string, unknown>>();
    const when = new Date(5);
    store.reset({ when, bytes: new Uint8Array([1, 2]) });
    const out = store.serialize();
    expect(out.when).toBeInstanceOf(Date);
    expect(out.bytes).toBeInstanceOf(Uint8Array);
  });
});

describe('createImmutableMobxStore crafted patches', () => {
  it('keeps a value with an own __proto__ key as data instead of swapping its prototype', () => {
    const store = createImmutableMobxStore<{ tasks: Record<string, Record<string, unknown>> }>();
    store.reset({ tasks: {} });
    store.apply(
      JSON.parse('[{"op":"add","path":["tasks","t1"],"value":{"__proto__":{"isAdmin":true}}}]')
    );
    const task = store.current().tasks.t1!;
    expect(task.isAdmin).toBeUndefined();
    expect(Object.getPrototypeOf(task)).toBe(Object.prototype);
    expect(Object.keys(task)).toEqual(['__proto__']);
  });
});

describe('createMobxLogStore', () => {
  it('tracks reset and append updates through MobX reactions', () => {
    const store = createMobxLogStore();
    store.reset({ baseOffset: 0, text: 'seed', truncated: false });

    const seen: string[] = [];
    const dispose = reaction(
      () => store.text(),
      (text) => seen.push(text),
      { fireImmediately: true }
    );

    store.append('\nnext');

    expect(seen).toEqual(['seed', 'seed\nnext']);
    dispose();
  });
});
