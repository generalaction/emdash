import { describe, expect, it, vi } from 'vitest';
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

  it('copies a snapshot exactly once and keeps patch values without copying', () => {
    const store = createPlainStore<{ items: Array<{ id: number }> }>();
    const materializer = createStateMaterializer(store);
    const data = { items: [{ id: 1 }] };
    materializer.seed({ generation: 1, sequence: 0, timestamp: 0, data });
    const seeded = store.current();
    expect(seeded).not.toBe(data);
    expect(seeded).toEqual(data);
    // The store keeps what the materializer handed it.
    const direct = createPlainStore<{ items: Array<{ id: number }> }>();
    direct.reset(data);
    expect(direct.current()).toBe(data);

    const items = [{ id: 2 }];
    materializer.apply(update([{ op: 'replace', path: ['items'], value: items }]));
    expect(store.current().items).toBe(items);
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
