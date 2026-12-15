import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { liveModel, liveState, mutation, type LiveModelDef } from '../../api';
import { cell, derived, family, flushStateTurn, revisionOf, snapshot } from '../core';
import { query } from '../query';
import { settleAsync } from '../testing';
import { expose } from './expose';

const contract = liveModel({
  key: z.object({ id: z.string() }),
  states: {
    value: liveState({ data: z.object({ count: z.number() }) }),
  },
  mutations: {
    increment: mutation({
      input: z.object({ by: z.number() }),
      data: z.void(),
      error: z.never(),
    }),
  },
});

const transcriptContract = liveModel({
  key: z.void(),
  states: {
    transcript: liveState({
      data: z.object({
        turn: z.object({
          messages: z.array(z.object({ text: z.string() })),
        }),
      }),
    }),
  },
  mutations: {},
});

describe('state expose bridge', () => {
  it.each([
    { resolver: 'sync', warm: false },
    { resolver: 'sync', warm: true },
    { resolver: 'async', warm: false },
    { resolver: 'async', warm: true },
  ] as const)(
    'settles an unchanged source revision ($resolver resolver, warm=$warm)',
    async ({ resolver, warm }) => {
      const base = cell({ count: 0 });
      // Source revision numbers need not start at zero when the bridge attaches.
      for (let count = 1; count <= 8; count += 1) base.set({ count });
      flushStateTurn();
      const provider = expose(
        contract,
        { value: resolver === 'async' ? async () => base : () => base },
        {
          mutations: {
            async increment(context) {
              await context.observed('value', revisionOf(base));
              return ok<void>();
            },
          },
        }
      );
      const lease = warm ? provider.acquireState({ id: 'one' }, 'value') : undefined;
      if (lease) await lease.ready();
      const result = provider.runMutation('increment', {
        key: { id: 'one' },
        input: { by: 0 },
        mutationId: 'unchanged',
      });
      // Observe settlement without waiting for the production 30-second timeout.
      let completed = false;
      void result.then(
        () => {
          completed = true;
        },
        () => {}
      );
      try {
        await settleAsync(30);
        expect(completed).toBe(true);
        await expect(result).resolves.toMatchObject({
          success: true,
          data: { cursors: [{ cursor: { generation: expect.any(Number), sequence: 0 } }] },
        });
        expect(snapshot(base).revision).toBe(8);
      } finally {
        await lease?.release();
        await provider.dispose();
        await result.catch(() => {});
      }
    }
  );

  it('settles coalesced untagged source updates through an async resolver', async () => {
    const base = cell({ count: 0 });
    const provider = expose(
      contract,
      { value: async () => base },
      {
        mutations: {
          async increment(context) {
            const revision = base.set({ count: 1 });
            base.set({ count: 2 });
            await context.observed('value', revision);
            return ok<void>();
          },
        },
      }
    );
    const lease = provider.acquireState({ id: 'one' }, 'value');
    const source = await lease.ready();
    const result = provider.runMutation('increment', {
      key: { id: 'one' },
      input: { by: 1 },
      mutationId: 'coalesced',
    });
    let completed = false;
    void result.then(
      () => {
        completed = true;
      },
      () => {}
    );
    try {
      await settleAsync(30);
      expect(completed).toBe(true);
      await expect(result).resolves.toMatchObject({ success: true });
      expect((await source.snapshot()).data).toEqual({ count: 2 });
    } finally {
      await lease.release();
      await provider.dispose();
      await result.catch(() => {});
    }
  });

  it('accepts typed live models with mutations without casts', () => {
    expectTypeOf(contract).toMatchTypeOf<LiveModelDef>();
  });

  it('waits for a cold query before resolving an acquired live source', async () => {
    const clock = createManualClock();
    const scope = createScope();
    const model = query({
      fetch: async () => ({ count: 1 }),
      debounceMs: 0,
      clock,
      scope,
    });
    const provider = expose(contract, { value: model });
    const lease = provider.acquireState({ id: 'one' }, 'value');
    let ready = false;
    const readySource = lease.ready().then((source) => {
      ready = true;
      return source;
    });

    await settleAsync();
    expect(ready).toBe(false);

    await clock.advanceBy(0);
    const source = await readySource;
    expect((await source.snapshot()).data).toEqual({ count: 1 });

    await lease.release();
    await provider.dispose();
    await scope.dispose();
  });

  it('waits for an async state resolver before resolving an acquired live source', async () => {
    const resolved = deferred<ReturnType<typeof cell<{ count: number }>>>();
    const provider = expose(contract, {
      value: () => resolved.promise,
    });
    const lease = provider.acquireState({ id: 'one' }, 'value');
    let ready = false;
    const readySource = lease.ready().then((source) => {
      ready = true;
      return source;
    });

    await settleAsync();
    expect(ready).toBe(false);

    const state = cell({ count: 4 });
    resolved.resolve(state);
    const source = await readySource;

    expect((await source.snapshot()).data).toEqual({ count: 4 });

    await lease.release();
    await provider.dispose();
  });

  it('releases upstream query demand after the last lease lingers out', async () => {
    const clock = createManualClock();
    let count = 0;
    const provider = expose(
      contract,
      {
        value: (_key, scope) =>
          query({
            fetch: async () => {
              count += 1;
              return { count };
            },
            debounceMs: 0,
            revalidateEveryMs: 10,
            clock,
            scope,
          }),
      },
      { clock, lingerMs: 5 }
    );

    const lease = provider.acquireState({ id: 'one' }, 'value');
    await clock.advanceBy(0);
    await lease.ready();
    await lease.release();
    await clock.advanceBy(5);
    await clock.advanceBy(20);

    expect(count).toBe(1);
    await provider.dispose();
  });

  it('observes mutation revisions through a derived exposed state', async () => {
    const base = cell({ count: 0 });
    const value = derived(() => ({ count: snapshot(base).value.count }));
    const provider = expose(
      contract,
      { value },
      {
        mutations: {
          async increment(context) {
            const revision = base.update(
              (previous) => ({ count: previous.count + context.input.by }),
              { mutationIds: [context.mutationId] }
            );
            await context.observed('value', revision);
            return ok<void>();
          },
        },
      }
    );
    const lease = provider.acquireState({ id: 'one' }, 'value');
    await lease.ready();

    const resultPromise = provider.runMutation('increment', {
      key: { id: 'one' },
      input: { by: 2 },
      mutationId: 'm1',
    });
    await settleAsync();
    flushStateTurn();
    const result = await resultPromise;

    expect(result.success).toBe(true);
    if (!result.success) throw new Error('Expected mutation success');
    expect(result.data.cursors).toHaveLength(1);
    expect((await (await lease.ready()).snapshot()).data).toEqual({ count: 2 });

    await lease.release();
    await provider.dispose();
  });

  it.each([
    { status: 'stale', tagged: false },
    { status: 'stale', tagged: true },
    { status: 'loading', tagged: false },
    { status: 'loading', tagged: true },
  ] as const)(
    'waits for publication of $status revisions (tagged=$tagged)',
    async ({ status, tagged }) => {
      const base = cell({ count: 0 });
      const provider = expose(
        contract,
        { value: base },
        {
          mutations: {
            async increment(context) {
              const revision = base.set(
                { count: context.input.by },
                {
                  status,
                  mutationIds: tagged ? [context.mutationId] : undefined,
                }
              );
              await context.observed('value', revision);
              return ok<void>();
            },
          },
        }
      );
      const lease = provider.acquireState({ id: 'one' }, 'value');
      const source = await lease.ready();
      const before = await source.snapshot();
      let completed = false;
      const resultPromise = provider
        .runMutation('increment', {
          key: { id: 'one' },
          input: { by: 2 },
          mutationId: 'm1',
        })
        .then((result) => {
          completed = true;
          return result;
        });

      try {
        await settleAsync(20);
        expect(completed).toBe(false);
        expect((await source.snapshot()).data).toEqual({ count: 0 });

        base.set({ count: 2 }, { status: 'live', mutationIds: ['m1'] });
        const result = await resultPromise;
        if (!result.success) throw new Error('Expected mutation success');
        const published = await source.snapshot();
        expect(published.data).toEqual({ count: 2 });
        expect(result.data.cursors[0]?.cursor).toEqual({
          generation: published.generation,
          sequence: published.sequence,
        });
        expect(published.sequence).toBeGreaterThan(before.sequence);
      } finally {
        base.set({ count: 2 }, { status: 'live', mutationIds: ['m1'] });
        await resultPromise;
        await lease.release();
        await provider.dispose();
      }
    }
  );

  it('settles an already published revision even when the current state is stale', async () => {
    const base = cell({ count: 0 });
    const provider = expose(
      contract,
      { value: base },
      {
        mutations: {
          async increment(context) {
            const revision = base.set(
              { count: context.input.by },
              { mutationIds: [context.mutationId] }
            );
            flushStateTurn();
            base.set({ count: context.input.by }, { status: 'stale' });
            await context.observed('value', revision);
            return ok<void>();
          },
        },
      }
    );
    const lease = provider.acquireState({ id: 'one' }, 'value');
    const source = await lease.ready();
    const result = await provider.runMutation('increment', {
      key: { id: 'one' },
      input: { by: 2 },
      mutationId: 'm1',
    });

    if (!result.success) throw new Error('Expected mutation success');
    const published = await source.snapshot();
    expect(published.data).toEqual({ count: 2 });
    expect(result.data.cursors[0]?.cursor).toEqual({
      generation: published.generation,
      sequence: published.sequence,
    });
    expect(snapshot(base).status).toBe('stale');
    await lease.release();
    await provider.dispose();
  });

  it('dedupes duplicate mutation ids while the handler is in flight', async () => {
    const base = cell({ count: 0 });
    const release = deferred<void>();
    let handlerCalls = 0;
    const deduped: string[] = [];
    const provider = expose(
      contract,
      { value: base },
      {
        mutations: {
          async increment(context) {
            handlerCalls += 1;
            await release.promise;
            const revision = base.update(
              (previous) => ({ count: previous.count + context.input.by }),
              { mutationIds: [context.mutationId] }
            );
            await context.observed('value', revision);
            return ok<void>();
          },
        },
        instrumentation: {
          mutationDeduped(event) {
            deduped.push(event.mutationId);
          },
        },
      }
    );

    const first = provider.runMutation('increment', {
      key: { id: 'one' },
      input: { by: 2 },
      mutationId: 'm1',
    });
    const second = provider.runMutation('increment', {
      key: { id: 'one' },
      input: { by: 2 },
      mutationId: 'm1',
    });
    await settleAsync();
    expect(handlerCalls).toBe(1);
    expect(deduped).toEqual(['m1']);

    release.resolve(undefined);
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual(secondResult);
    expect(handlerCalls).toBe(1);
    expect(snapshot(base).value).toEqual({ count: 2 });
    await provider.dispose();
  });

  it('keeps a family member retained while an exposed record is leased past linger', async () => {
    const clock = createManualClock();
    const key = { id: 'one' };
    let source = 1;
    let instances = 0;
    const models = family(
      (_key: typeof key, scope) => {
        instances += 1;
        return query({
          fetch: async () => ({ count: source }),
          debounceMs: 0,
          clock,
          scope,
        });
      },
      { clock, lingerMs: 5, name: 'expose-family-retention-test' }
    );
    const provider = expose(
      contract,
      {
        value: (memberKey, scope) => {
          scope.add(models.retain(memberKey));
          return models(memberKey);
        },
      },
      {
        clock,
        lingerMs: 5,
        mutations: {
          async increment(context) {
            source += context.input.by;
            await context.observed(
              'value',
              models(context.key).refresh({ mutationIds: [context.mutationId] })
            );
            return ok<void>();
          },
        },
      }
    );
    const lease = provider.acquireState(key, 'value');
    await clock.advanceBy(0);
    await lease.ready();

    await clock.advanceBy(20);
    const result = await provider.runMutation('increment', {
      key,
      input: { by: 2 },
      mutationId: 'm1',
    });

    expect(result.success).toBe(true);
    expect(instances).toBe(1);
    expect((await (await lease.ready()).snapshot()).data).toEqual({ count: 3 });

    await lease.release();
    await provider.dispose();
    await models.dispose();
  });

  it('disposes records created only by mutation observation after linger', async () => {
    const clock = createManualClock();
    const base = cell({ count: 0 });
    let disposed = 0;
    const provider = expose(
      contract,
      {
        value: (_key, scope) => {
          scope.add(() => {
            disposed += 1;
          });
          return base;
        },
      },
      {
        clock,
        lingerMs: 5,
        mutations: {
          async increment(context) {
            const revision = base.update(
              (previous) => ({ count: previous.count + context.input.by }),
              { mutationIds: [context.mutationId] }
            );
            await context.observed('value', revision);
            return ok<void>();
          },
        },
      }
    );

    const result = await provider.runMutation('increment', {
      key: { id: 'one' },
      input: { by: 2 },
      mutationId: 'm1',
    });
    expect(result.success).toBe(true);
    expect(disposed).toBe(0);

    await clock.advanceBy(5);
    expect(disposed).toBe(1);

    await provider.dispose();
  });

  it('can publish structural diffs instead of whole-value replacements', async () => {
    const state = cell({
      turn: {
        messages: [{ text: 'hello' }],
      },
    });
    const provider = expose(
      transcriptContract,
      { transcript: state },
      { publish: { transcript: 'diff' } }
    );
    const lease = provider.acquireState(undefined, 'transcript');
    const source = await lease.ready();
    const updates: unknown[] = [];
    const unsubscribe = await source.subscribe((update) => updates.push(update));

    state.set({
      turn: {
        messages: [{ text: 'hello world' }],
      },
    });
    flushStateTurn();

    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      delta: [{ op: 'replace', path: ['turn', 'messages', 0, 'text'], value: 'hello world' }],
    });

    unsubscribe();
    await lease.release();
    await provider.dispose();
  });

  it('skips unchanged stale-to-live replacements when publish mode is replace-if-changed while settling mutations', async () => {
    const clock = createManualClock();
    const scope = createScope();
    let count = 1;
    const model = query({
      fetch: async () => ({ count }),
      debounceMs: 0,
      clock,
      scope,
    });
    const provider = expose(
      contract,
      { value: model },
      {
        publish: { value: 'replace-if-changed' },
        mutations: {
          async increment(context) {
            count += context.input.by;
            await context.observed('value', model.refresh({ mutationIds: [context.mutationId] }));
            return ok<void>();
          },
        },
      }
    );
    const lease = provider.acquireState({ id: 'one' }, 'value');
    await clock.advanceBy(0);
    const source = await lease.ready();
    const updates: unknown[] = [];
    const unsubscribe = await source.subscribe((update) => updates.push(update));

    try {
      model.invalidate();
      await clock.advanceBy(0);
      expect(updates).toHaveLength(0);

      // An unchanged mutation still settles with the current cursor without emitting.
      const noopMutation = await provider.runMutation('increment', {
        key: { id: 'one' },
        input: { by: 0 },
        mutationId: 'm-noop',
      });
      expect(noopMutation).toMatchObject({
        success: true,
        data: { cursors: [{ cursor: { generation: expect.any(Number), sequence: 0 } }] },
      });
      expect(updates).toHaveLength(0);

      // A real change emits a single root replacement carrying its mutationId.
      const changedMutation = await provider.runMutation('increment', {
        key: { id: 'one' },
        input: { by: 2 },
        mutationId: 'm-change',
      });
      expect(changedMutation).toMatchObject({
        success: true,
        data: { cursors: [{ cursor: { generation: expect.any(Number), sequence: 1 } }] },
      });
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        delta: [{ op: 'replace', path: [], value: { count: 3 } }],
        mutationIds: ['m-change'],
      });
    } finally {
      unsubscribe();
      await lease.release();
      await provider.dispose();
      await scope.dispose();
    }
  });

  it('publishes bounded-diff patches, falls back on null, and rejects waiters on refresh error', async () => {
    const clock = createManualClock();
    const scope = createScope();
    const listContract = liveModel({
      key: z.object({ id: z.string() }),
      states: {
        list: liveState({ data: z.object({ items: z.array(z.string()) }) }),
      },
      mutations: {
        refresh: mutation({ input: z.void(), data: z.void(), error: z.never() }),
      },
    });
    let items = ['a', 'b'];
    let failNext = false;
    const model = query({
      fetch: async () => {
        if (failNext) throw new Error('boom');
        return { items: [...items] };
      },
      debounceMs: 0,
      clock,
      scope,
    });
    const provider = expose(
      listContract,
      { list: model },
      {
        publish: {
          list: {
            mode: 'bounded-diff',
            diff: (curr, next) => {
              if (
                curr.items.length === next.items.length &&
                curr.items.every((v, i) => v === next.items[i])
              ) {
                return [];
              }
              if (next.items.length === curr.items.length && curr.items[0] === next.items[0]) {
                return [{ op: 'replace', path: ['items', 1], value: next.items[1] }];
              }
              return null;
            },
          },
        },
        mutations: {
          async refresh(context) {
            await context.observed('list', model.refresh({ mutationIds: [context.mutationId] }));
            return ok<void>();
          },
        },
      }
    );
    const lease = provider.acquireState({ id: 'one' }, 'list');
    await clock.advanceBy(0);
    const source = await lease.ready();
    const updates: unknown[] = [];
    const unsubscribe = await source.subscribe((update) => updates.push(update));

    try {
      // Unchanged refresh emits nothing and keeps cursor at sequence 0.
      const noop = await provider.runMutation('refresh', {
        key: { id: 'one' },
        input: undefined,
        mutationId: 'm0',
      });
      expect(noop).toMatchObject({
        success: true,
        data: { cursors: [{ cursor: { sequence: 0 } }] },
      });
      expect(updates).toHaveLength(0);

      // Sparse change emits bounded row patch with mutationId.
      items = ['a', 'c'];
      const sparse = await provider.runMutation('refresh', {
        key: { id: 'one' },
        input: undefined,
        mutationId: 'm1',
      });
      expect(sparse).toMatchObject({
        success: true,
        data: { cursors: [{ cursor: { sequence: 1 } }] },
      });
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        delta: [{ op: 'replace', path: ['items', 1], value: 'c' }],
        mutationIds: ['m1'],
      });

      // Null fallback emits root replacement when changed.
      items = ['x', 'y', 'z'];
      const fallback = await provider.runMutation('refresh', {
        key: { id: 'one' },
        input: undefined,
        mutationId: 'm2',
      });
      expect(fallback).toMatchObject({
        success: true,
        data: { cursors: [{ cursor: { sequence: 2 } }] },
      });
      expect(updates).toHaveLength(2);
      expect(updates[1]).toMatchObject({
        delta: [{ op: 'replace', path: [], value: { items: ['x', 'y', 'z'] } }],
        mutationIds: ['m2'],
      });

      // Stale refresh error rejects overlapping reader and mutation without emitting.
      failNext = true;
      model.invalidate();
      const pendingLease = provider.acquireState({ id: 'one' }, 'list');
      const readyPromise = pendingLease.ready();
      const readyRejection = expect(readyPromise).rejects.toThrow('boom');
      await clock.advanceBy(0);
      await readyRejection;
      expect(updates).toHaveLength(2);
      await pendingLease.release();

      // Recovery publishes cleanly against the last published state.
      failNext = false;
      items = ['x', 'y2', 'z'];
      await model.refresh();
      expect(updates).toHaveLength(3);
      expect(updates[2]).toMatchObject({
        delta: [{ op: 'replace', path: ['items', 1], value: 'y2' }],
      });
      expect((await source.snapshot()).data).toEqual({ items: ['x', 'y2', 'z'] });
    } finally {
      unsubscribe();
      await lease.release();
      await provider.dispose();
      await scope.dispose();
    }
  });
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}
