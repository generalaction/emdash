import { waitFor } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resyncRetry } from '../follower';
import { LiveStateClient, type LiveChangeMeta } from './client';
import { UnsafePatchError } from './patch-safety';
import { LiveStateSource } from './source';

const stateSchema = z.object({
  count: z.number(),
  label: z.string(),
});

type State = z.infer<typeof stateSchema>;

function makeState(overrides: Partial<State> = {}): State {
  return { count: 0, label: 'initial', ...overrides };
}

function setup(initial: State = makeState(), generation = 1000) {
  const server = new LiveStateSource<State>(initial, generation);
  const onChange = vi.fn<(value: State, meta: LiveChangeMeta) => void>();
  const refetchSnapshot = vi.fn(async () => server.snapshot());
  const client = new LiveStateClient<State>(stateSchema, refetchSnapshot, onChange, {
    onResyncFailed: resyncRetry(),
  });
  client.seed(server.snapshot());
  server.subscribe((update) => client.applyUpdate(update));
  return { server, client, onChange, refetchSnapshot };
}

describe('LiveStateSource and LiveStateClient', () => {
  it('gives every reseed a new generation, even within one millisecond', () => {
    const server = new LiveStateSource(makeState(), 1000);
    const now = vi.spyOn(Date, 'now').mockReturnValue(5_000);
    try {
      server.reseed(makeState({ count: 1 }));
      const first = server.cursor.generation;
      server.reseed(makeState({ count: 2 }));
      expect(server.cursor.generation).toBeGreaterThan(first);
    } finally {
      now.mockRestore();
    }
  });

  it('applies server mutations to the client', () => {
    const { server, client } = setup();
    server.produce((draft) => {
      draft.count = 42;
    });
    expect(client.getSnapshot()).toMatchObject({ count: 42 });
  });

  it('returns cursors from produce and no-op produce', () => {
    const { server } = setup();
    const noOpCursor = server.produce(() => {
      /* no change */
    });
    expect(noOpCursor).toEqual({ generation: 1000, sequence: 0 });

    const cursor = server.produce((draft) => {
      draft.count = 1;
    });
    expect(cursor).toEqual({ generation: 1000, sequence: 1 });
    expect(server.cursor).toEqual(cursor);
  });

  it('emits mutation IDs on tagged produce calls', () => {
    const server = new LiveStateSource<State>(makeState(), 1000);
    const updates: unknown[] = [];
    server.subscribe((update) => updates.push(update));

    server.produce(
      (draft) => {
        draft.count = 1;
      },
      { mutationIds: ['m1'] }
    );

    expect(updates).toMatchObject([{ mutationIds: ['m1'] }]);
  });

  it('passes seed and update metadata to onChange', () => {
    const { server, onChange } = setup();
    expect(onChange).toHaveBeenLastCalledWith(makeState(), { kind: 'seed' });

    server.produce(
      (draft) => {
        draft.count = 2;
      },
      { mutationIds: ['m1'] }
    );

    expect(onChange).toHaveBeenLastCalledWith(makeState({ count: 2 }), {
      kind: 'update',
      mutationIds: ['m1'],
    });
  });

  it('waits for cursors to catch up', async () => {
    const { server, client } = setup();
    const wait = client.waitForCursor({ generation: 1000, sequence: 1 });

    server.produce((draft) => {
      draft.count = 1;
    });

    await expect(wait).resolves.toBeUndefined();
  });

  it('resolves cursor waiters when a resync jumps to a newer generation', async () => {
    const { server, client } = setup(makeState(), 1000);
    const wait = client.waitForCursor({ generation: 1000, sequence: 3 });

    server.reseed(makeState({ count: 10 }));
    server.produce((draft) => {
      draft.count = 11;
    });

    await expect(wait).resolves.toBeUndefined();
    expect(client.cursor?.generation).toBeGreaterThan(1000);
  });

  it('emits instrumentation when a generation mismatch causes resync', async () => {
    const server = new LiveStateSource<State>(makeState(), 1000);
    const resyncs: unknown[] = [];
    const client = new LiveStateClient<State>(stateSchema, async () => server.snapshot(), vi.fn(), {
      topic: 'state|demo',
      onResyncFailed: resyncRetry(),
      instrumentation: {
        resync: (event) => resyncs.push(event),
      },
    });
    client.seed(server.snapshot());
    server.subscribe((update) => client.applyUpdate(update));

    server.reseed(makeState({ count: 10 }));
    server.produce((draft) => {
      draft.count = 11;
    });
    await waitFor(() => resyncs.length > 0);

    expect(resyncs).toMatchObject([
      {
        topic: 'state|demo',
        reason: 'generation',
      },
    ]);
  });

  it('refreshes from a fresh snapshot on demand', async () => {
    const server = new LiveStateSource<State>(makeState(), 1000);
    const onChange = vi.fn<(value: State, meta: LiveChangeMeta) => void>();
    const refetchSnapshot = vi.fn(async () => server.snapshot());
    const client = new LiveStateClient<State>(stateSchema, refetchSnapshot, onChange, {
      onResyncFailed: resyncRetry(),
    });
    client.seed(server.snapshot());

    server.produce((draft) => {
      draft.count = 12;
    });
    await client.refresh();

    expect(client.getSnapshot()).toEqual(makeState({ count: 12 }));
    expect(refetchSnapshot).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(makeState({ count: 12 }), { kind: 'seed' });
  });

  it('waits for tagged mutations', async () => {
    const { server, client } = setup();
    const wait = client.waitForMutation('m1');

    server.produce(
      (draft) => {
        draft.count = 1;
      },
      { mutationIds: ['m1'] }
    );

    await expect(wait).resolves.toBeUndefined();
  });

  it('times out cursor waiters', async () => {
    vi.useFakeTimers();
    try {
      const { client } = setup();
      const wait = client.waitForCursor({ generation: 1000, sequence: 1 }, 10);
      vi.advanceTimersByTime(10);
      await expect(wait).rejects.toThrow('Timed out waiting for live cursor');
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips emitting in replaceIfChanged when structurally equal and emits root replace with mutationIds when changed', () => {
    const server = new LiveStateSource<State>(makeState(), 1000);
    const updates: unknown[] = [];
    server.subscribe((update) => updates.push(update));

    const unchanged = server.replaceIfChanged(makeState(), { mutationIds: ['m0'] });
    expect(unchanged).toEqual({ generation: 1000, sequence: 0 });
    expect(updates).toHaveLength(0);

    const changed = server.replaceIfChanged(makeState({ count: 7 }), { mutationIds: ['m1'] });
    expect(changed).toEqual({ generation: 1000, sequence: 1 });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      baseSequence: 0,
      sequence: 1,
      delta: [{ op: 'replace', path: [], value: { count: 7, label: 'initial' } }],
      mutationIds: ['m1'],
    });

    const unchangedAfter = server.replaceIfChanged(makeState({ count: 7 }));
    expect(unchangedAfter).toEqual({ generation: 1000, sequence: 1 });
    expect(updates).toHaveLength(1);
  });

  it('publishes bounded diffs, isolates emitted patch values, and falls back to replaceIfChanged on null', () => {
    const itemsSchema = z.object({
      items: z.array(z.object({ id: z.string(), meta: z.object({ rev: z.number() }) })),
    });
    type ItemsState = z.infer<typeof itemsSchema>;
    const initial: ItemsState = {
      items: [
        { id: 'a', meta: { rev: 1 } },
        { id: 'b', meta: { rev: 1 } },
      ],
    };
    const server = new LiveStateSource<ItemsState>(initial, 1000);
    const client = new LiveStateClient<ItemsState>(
      itemsSchema,
      async () => server.snapshot(),
      vi.fn(),
      { onResyncFailed: resyncRetry() }
    );
    client.seed(server.snapshot());
    server.subscribe((update) => client.applyUpdate(update));
    const updates: Array<{ delta: unknown; mutationIds?: string[]; sequence: number }> = [];
    server.subscribe((update) => {
      updates.push(update);
      // Mutating a received patch value must never corrupt the source's internal state.
      const first = (update.delta as Array<{ value?: { meta?: { rev: number } } }>)[0];
      if (first?.value?.meta) first.value.meta.rev = 999;
    });

    const diffSpy = vi.fn(() => [
      { op: 'replace' as const, path: ['items', 0], value: initial.items[0] },
    ]);
    expect(server.replaceWithDiff(initial, diffSpy)).toEqual({ generation: 1000, sequence: 0 });
    expect(diffSpy).not.toHaveBeenCalled();

    // Empty patch list skips publication.
    expect(
      server.replaceWithDiff(
        {
          items: [
            { id: 'a', meta: { rev: 1 } },
            { id: 'b', meta: { rev: 1 } },
          ],
        },
        () => []
      )
    ).toEqual({ generation: 1000, sequence: 0 });
    expect(updates).toHaveLength(0);

    // Bounded patch publishes once, keeps source isolated from subscriber mutation, and updates client.
    const next: ItemsState = {
      items: [
        { id: 'a', meta: { rev: 2 } },
        { id: 'b', meta: { rev: 1 } },
      ],
    };
    const cursor = server.replaceWithDiff(
      next,
      (_curr, incoming) => [{ op: 'replace', path: ['items', 0], value: incoming.items[0] }],
      { mutationIds: ['m-diff'] }
    );
    expect(cursor).toEqual({ generation: 1000, sequence: 1 });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ sequence: 1, mutationIds: ['m-diff'] });
    expect(server.snapshot().data).toEqual(next);
    expect(client.getSnapshot()).toEqual(next);

    // Null fallback skips equal state and emits a root replace when changed.
    expect(
      server.replaceWithDiff(
        {
          items: [
            { id: 'a', meta: { rev: 2 } },
            { id: 'b', meta: { rev: 1 } },
          ],
        },
        () => null
      )
    ).toEqual({ generation: 1000, sequence: 1 });
    expect(updates).toHaveLength(1);

    const replaced: ItemsState = { items: [{ id: 'z', meta: { rev: 3 } }] };
    expect(server.replaceWithDiff(replaced, () => null, { mutationIds: ['m-fb'] })).toEqual({
      generation: 1000,
      sequence: 2,
    });
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({
      delta: [{ op: 'replace', path: [], value: replaced }],
      mutationIds: ['m-fb'],
    });
    expect(client.getSnapshot()).toEqual(replaced);

    // Malformed patches fail before advancing state or cursor.
    expect(() => server.replaceWithDiff({ items: [] }, () => [{ op: 'remove', path: [] }])).toThrow(
      UnsafePatchError
    );
    expect(server.cursor).toEqual({ generation: 1000, sequence: 2 });
    expect(server.snapshot().data).toEqual(replaced);
    expect(updates).toHaveLength(2);
  });
});
