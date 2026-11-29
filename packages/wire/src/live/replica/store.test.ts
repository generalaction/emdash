import { describe, expect, it, vi } from 'vitest';
import { markReceivedCopy } from '../../api/ownership';
import type { Patch } from '../state/immer-setup';
import { UnsafePatchError } from '../state/patch-safety';
import { createPlainStore, createStateMaterializer, type StateStore } from './store';

const snapshot = { generation: 1, sequence: 0, timestamp: 0, data: { tasks: {} } };
const update = (delta: unknown) => ({
  generation: 1,
  baseSequence: 0,
  sequence: 1,
  timestamp: 0,
  delta,
});

describe('createStateMaterializer', () => {
  it('refuses malformed deltas before any store sees them', () => {
    const apply = vi.fn((_patches: Patch[]) => ({ tasks: {} }));
    const custom: StateStore<{ tasks: object }> = {
      reset: vi.fn(),
      apply,
      current: () => ({ tasks: {} }),
      serialize: () => ({ tasks: {} }),
    };
    const materializer = createStateMaterializer(custom);
    materializer.seed(snapshot);

    const result = materializer.apply(
      update(JSON.parse('[{"op":"move","from":["a"],"path":["tasks","t"]}]'))
    );

    expect(result).toMatchObject({ ok: false, reason: 'patch-failed' });
    expect(result.ok ? undefined : result.details?.error).toBeInstanceOf(UnsafePatchError);
    expect(apply).not.toHaveBeenCalled();
  });

  it('hands every store a private clone of the snapshot', () => {
    const reset = vi.fn();
    const custom: StateStore<{ tasks: Record<string, unknown> }> = {
      reset,
      apply: () => ({ tasks: {} }),
      current: () => ({ tasks: {} }),
      serialize: () => ({ tasks: {} }),
    };
    const data = JSON.parse('{"tasks":{"__proto__":{"isAdmin":true}}}');
    createStateMaterializer(custom).seed({ generation: 1, sequence: 0, timestamp: 0, data });

    const received = reset.mock.calls[0]?.[0];
    expect(received).not.toBe(data);
    expect(received.tasks).not.toBe(data.tasks);
    expect(received).toStrictEqual(data);
    expect(Object.hasOwn(received.tasks, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(received.tasks)).toBe(Object.prototype);
  });

  it('applies a value with an own __proto__ key as data', () => {
    const store = createPlainStore<{ tasks: Record<string, Record<string, unknown>> }>();
    const materializer = createStateMaterializer(store);
    materializer.seed(snapshot);
    expect(
      materializer.apply(
        update(JSON.parse('[{"op":"add","path":["tasks","t"],"value":{"__proto__":{"x":1}}}]'))
      )
    ).toEqual({ ok: true });
    expect(store.current().tasks.t!.x).toBeUndefined();
    expect(Object.keys(store.current().tasks.t!)).toEqual(['__proto__']);
  });

  it('copies a snapshot exactly once', () => {
    const store = createPlainStore<{ items: Array<{ id: number }> }>();
    const data = { items: [{ id: 1 }] };
    createStateMaterializer(store).seed({ generation: 1, sequence: 0, timestamp: 0, data });
    expect(store.current()).not.toBe(data);
    expect(store.current()).toEqual(data);
    // The store keeps what the materializer handed it.
    const direct = createPlainStore<{ items: Array<{ id: number }> }>();
    direct.reset(data);
    expect(direct.current()).toBe(data);
  });

  it('keeps patch values of a delivered private copy and copies everything else', () => {
    const seeded = () => {
      const store = createPlainStore<{ items: Array<{ id: number }> }>();
      const materializer = createStateMaterializer(store);
      materializer.seed({ generation: 1, sequence: 0, timestamp: 0, data: { items: [] } });
      return { store, materializer };
    };
    // Marked by a transport as the receiver's own copy: kept as is.
    const ownedItems = [{ id: 2 }];
    const owned = update([{ op: 'replace', path: ['items'], value: ownedItems }]);
    markReceivedCopy({ kind: 'update', update: owned });
    const first = seeded();
    first.materializer.apply(owned);
    expect(first.store.current().items).toBe(ownedItems);

    // A second consumer of the same delivered object (fan-out on one connection) copies it.
    const second = seeded();
    second.materializer.apply(owned);
    expect(second.store.current().items).not.toBe(ownedItems);
    expect(second.store.current().items).toEqual([{ id: 2 }]);

    // Not marked (direct subscription, worker channel): copied.
    const unmarkedItems = [{ id: 3 }];
    const unmarked = update([{ op: 'replace', path: ['items'], value: unmarkedItems }]);
    const third = seeded();
    third.materializer.apply(unmarked);
    expect(third.store.current().items).not.toBe(unmarkedItems);
    expect(third.store.current().items).toEqual([{ id: 3 }]);
  });

  it('applies ordinary deltas', () => {
    const store = createPlainStore<{ tasks: Record<string, unknown> }>();
    const materializer = createStateMaterializer(store);
    materializer.seed(snapshot);
    expect(
      materializer.apply(update([{ op: 'add', path: ['tasks', 'constructor'], value: 1 }]))
    ).toEqual({ ok: true });
    expect(Object.hasOwn(store.current().tasks, 'constructor')).toBe(true);
  });
});
