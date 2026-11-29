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
  it('refuses unsafe deltas before any store sees them', () => {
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
      update(JSON.parse('[{"op":"add","path":["tasks","t"],"value":{"__proto__":{"x":1}}}]'))
    );

    expect(result).toMatchObject({ ok: false, reason: 'patch-failed' });
    expect(result.ok ? undefined : result.details?.error).toBeInstanceOf(UnsafePatchError);
    expect(apply).not.toHaveBeenCalled();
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
