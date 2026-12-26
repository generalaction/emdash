import { createScope } from '@emdash/shared/concurrency';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  cell,
  derived,
  family,
  observe,
  optimistic,
  peek,
  pin,
  query,
  revisionOf,
  snapshot,
  whenReady,
  type Cell,
  type OptimisticView,
  type Query,
  type Readable,
  type RemoteState,
  type Revision,
  type Snapshot,
} from './index';

type Foo = { foo: string };
type FooBar = Foo & { bar: number };

/**
 * Value type inferred from a node, the way every generic `Readable<T>` consumer infers it. `T` is
 * returned in a function so that comparing results is exact about `undefined`.
 */
declare function inferred<T>(node: Readable<T>): () => T;

describe('Readable value inference', () => {
  it('rejects unguarded reads of values that can be undefined', () => {
    // Compiled by `typecheck`, never run: each read below would throw before hydration.
    const unguarded = (
      remoteState: RemoteState<Foo>,
      cellUndefined: Cell<Foo | undefined>,
      options: { scope: ReturnType<typeof createScope> }
    ) => {
      // @ts-expect-error a remote state has no value until its first wire snapshot
      observe(remoteState, (current) => current.value.foo, options);
      // @ts-expect-error the cell can hold undefined
      void peek(cellUndefined).foo;
      // @ts-expect-error a remote state has no value until its first wire snapshot
      void snapshot(remoteState).value.foo;
      // @ts-expect-error settling with an error leaves the value undefined
      void whenReady(remoteState, options).then((current) => current.value.foo);

      observe(remoteState, (current) => current.value?.foo, options);
      void peek(cellUndefined)?.foo;
      void snapshot(remoteState).value?.foo;
    };
    expect(unguarded).toBeTypeOf('function');
  });

  it('infers the exact value type of every node kind', () => {
    const check = (nodes: {
      readable: Readable<string>;
      readableUndefined: Readable<string | undefined>;
      readableNull: Readable<string | null>;
      cell: Cell<Foo>;
      cellUndefined: Cell<Foo | undefined>;
      query: Query<Foo>;
      remote: RemoteState<Foo>;
      optimistic: OptimisticView<Foo>;
    }) => {
      expectTypeOf(inferred(nodes.readable)).toEqualTypeOf<() => string>();
      expectTypeOf(inferred(nodes.readableUndefined)).toEqualTypeOf<() => string | undefined>();
      expectTypeOf(inferred(nodes.readableNull)).toEqualTypeOf<() => string | null>();
      expectTypeOf(inferred(nodes.cell)).toEqualTypeOf<() => Foo>();
      expectTypeOf(inferred(nodes.cellUndefined)).toEqualTypeOf<() => Foo | undefined>();
      expectTypeOf(inferred(nodes.query)).toEqualTypeOf<() => Foo | undefined>();
      expectTypeOf(inferred(nodes.remote)).toEqualTypeOf<() => Foo | undefined>();
      expectTypeOf(inferred(nodes.optimistic)).toEqualTypeOf<() => Foo | undefined>();

      expectTypeOf(peek(nodes.readable)).toEqualTypeOf<string>();
      expectTypeOf(peek(nodes.remote)).toEqualTypeOf<Foo | undefined>();
      expectTypeOf(snapshot(nodes.readable)).toEqualTypeOf<Snapshot<string>>();
      expectTypeOf(snapshot(nodes.remote)).toEqualTypeOf<Snapshot<Foo | undefined>>();
    };
    expect(check).toBeTypeOf('function');
  });

  it('keeps Readable covariant and strict', () => {
    expectTypeOf<Readable<FooBar>>().toExtend<Readable<Foo>>();
    expectTypeOf<Readable<Foo>>().toExtend<Readable<Foo | undefined>>();
    expectTypeOf<Readable<Foo | undefined>>().toExtend<Readable<unknown>>();
    expectTypeOf<RemoteState<FooBar>>().toExtend<Readable<Foo | undefined>>();
    expectTypeOf<Cell<Foo>>().toExtend<Readable<Foo>>();

    expectTypeOf<Readable<Foo>>().not.toExtend<Readable<FooBar>>();
    expectTypeOf<Readable<Foo | undefined>>().not.toExtend<Readable<Foo>>();
    expectTypeOf<Readable<string>>().not.toExtend<Readable<void>>();
  });

  it('preserves the value type through the primitives', async () => {
    const scope = createScope();
    const source = cell<Foo | undefined>(undefined);
    const length = derived(() => snapshot(source).value?.foo.length ?? 0);
    const members = family((_key: string) => cell<Foo | undefined>(undefined), { scope });
    const fetched = query<Foo>({ fetch: async () => ({ foo: 'fetched' }), scope });
    const view = optimistic(source);

    expectTypeOf(length).toEqualTypeOf<Readable<number | undefined>>();
    expectTypeOf(peek(members('a'))).toEqualTypeOf<Foo | undefined>();
    expectTypeOf(peek(fetched)).toEqualTypeOf<Foo | undefined>();
    expectTypeOf(view).toEqualTypeOf<OptimisticView<Foo>>();
    expectTypeOf(revisionOf(source)).toEqualTypeOf<Revision>();
    pin(scope, [source, length, members('a'), view]);

    expect([source, members('a'), fetched, view].map((node) => peek<unknown>(node))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    source.set({ foo: 'set' });
    expect(peek(view)).toEqual({ foo: 'set' });
    expect(peek(length)).toBe(3);
    // The carrier exists only in the type system.
    expect(source.__stateValue).toBeUndefined();
    await scope.dispose();
  });
});
