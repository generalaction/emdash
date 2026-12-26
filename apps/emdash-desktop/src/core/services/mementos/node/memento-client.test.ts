import { defineVersionedSchema } from '@emdash/core/primitives/versioned-schema/api';
import { deferred, waitFor } from '@emdash/shared/testing';
import { autorun, observable, reaction, runInAction } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineMemento } from '@core/primitives/mementos/api';
import { MementoClient } from '@core/primitives/mementos/browser/memento-client';
import { sanitizedMemento } from '@core/primitives/mementos/browser/sanitized';
import { defineSubject } from '@core/primitives/subjects/api';
import { createSetup, readyWithFakeTimers } from './testing/memento-setup';

const taskSubject = defineSubject({
  kind: 'task',
  key: z.object({ taskId: z.string() }),
  encode: ({ taskId }) => taskId,
});

const drawerV1Schema = z.object({
  version: z.literal('1'),
  open: z.boolean(),
});
const drawerV2Schema = z.object({
  version: z.literal('2'),
  open: z.boolean(),
  height: z.number(),
});
const drawerSchema = defineVersionedSchema()
  .initial('1', drawerV1Schema)
  .version('2', drawerV2Schema, (value) => ({
    version: '2' as const,
    open: value.open,
    height: 240,
  }))
  .build();
const drawerMemento = defineMemento({
  id: 'tasks.drawer',
  subject: taskSubject,
  schema: drawerSchema,
  default: { version: '2' as const, open: false, height: 240 },
});
const editorMemento = defineMemento({
  id: 'tasks.editor',
  subject: taskSubject,
  schema: drawerSchema,
  default: { version: '2' as const, open: false, height: 240 },
});
const transientMemento = defineMemento({
  id: 'tasks.scroll',
  subject: taskSubject,
  schema: drawerSchema,
  default: { version: '2' as const, open: false, height: 0 },
  retention: { tier: 'transient', maxEntries: 1 },
});

describe('MementoClient', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(cleanups.splice(0).map(async (cleanup) => await cleanup()));
  });

  it('hydrates one memento and migrates its version on read', async () => {
    const setup = await createSetup(cleanups);
    setup.persistence.upsert(
      { mementoId: drawerMemento.id, kind: 'task', key: 'task-1' },
      {
        version: '1',
        data: JSON.stringify({ version: '1', open: true }),
        updatedAt: 1,
      }
    );
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const handle = space.handle(drawerMemento);

    await space.ready;

    expect(handle.value).toEqual({ version: '2', open: true, height: 240 });
  });

  it('prefetches cataloged mementos before a subject space becomes ready', async () => {
    const setup = await createSetup(cleanups, { catalog: [drawerMemento] });
    setup.persistence.upsert(
      { mementoId: drawerMemento.id, kind: 'task', key: 'task-1' },
      {
        version: '2',
        data: JSON.stringify({ version: '2', open: true, height: 300 }),
        updatedAt: 1,
      }
    );
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    await space.ready;
    setup.persistence.deleteAll();

    expect(space.handle(drawerMemento).value).toEqual({
      version: '2',
      open: true,
      height: 300,
    });
  });

  it('flips the observable isHydrated from false to true when ready resolves', async () => {
    const setup = await createSetup(cleanups, { catalog: [drawerMemento] });
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    expect(space.isHydrated).toBe(false);
    const observed: boolean[] = [];
    const dispose = reaction(
      () => space.isHydrated,
      (value) => observed.push(value)
    );

    await space.ready;

    expect(space.isHydrated).toBe(true);
    expect(observed).toEqual([true]);
    dispose();
  });

  it('falls back to the default for missing, invalid, and future-version rows', async () => {
    const setup = await createSetup(cleanups);
    const missing = setup.client.subject(taskSubject({ taskId: 'missing' }));
    const invalid = setup.client.subject(taskSubject({ taskId: 'invalid' }));
    const future = setup.client.subject(taskSubject({ taskId: 'future' }));
    setup.persistence.upsert(
      { mementoId: drawerMemento.id, kind: 'task', key: 'invalid' },
      { version: '1', data: '{broken', updatedAt: 1 }
    );
    setup.persistence.upsert(
      { mementoId: drawerMemento.id, kind: 'task', key: 'future' },
      { version: '99', data: '{"version":"99","open":true}', updatedAt: 1 }
    );
    const handles = [
      missing.handle(drawerMemento),
      invalid.handle(drawerMemento),
      future.handle(drawerMemento),
    ];

    await Promise.all([missing.ready, invalid.ready, future.ready]);

    expect(handles.map(({ value }) => value)).toEqual([
      drawerMemento.default,
      drawerMemento.default,
      drawerMemento.default,
    ]);
  });

  describe('when the stored value cannot be read', () => {
    const subject = taskSubject({ taskId: 'task-1' });
    const key = { mementoId: drawerMemento.id, kind: 'task', key: 'task-1' };
    const stored = {
      version: '2',
      data: JSON.stringify({ version: '2', open: true, height: 300 }),
      updatedAt: 1,
    };
    const change = { version: '2' as const, open: false, height: 10 };

    async function failReads(setup: Awaited<ReturnType<typeof createSetup>>, times = Infinity) {
      const getRow = setup.persistence.getRow.bind(setup.persistence);
      return vi.spyOn(setup.persistence, 'getRow').mockImplementation((rowKey) => {
        if (times-- > 0) throw new Error('database is locked');
        return getRow(rowKey);
      });
    }

    it('reads again and becomes ready with the stored value', async () => {
      const setup = await createSetup(cleanups);
      setup.persistence.upsert(key, stored);
      const reads = await failReads(setup, 1);
      const handle = setup.client.subject(subject).handle(drawerMemento);
      await handle.ready;

      expect(reads.mock.calls.length).toBeGreaterThan(1);
      expect(handle.value).toEqual({ version: '2', open: true, height: 300 });
      handle.update(change);
      await handle.flush();
      expect(JSON.parse(setup.persistence.snapshot()[0]!.data)).toEqual(change);
    });

    it('never saves over a value it could not show, also once reads work again', async () => {
      const setup = await createSetup(cleanups);
      setup.persistence.upsert(key, stored);
      const reads = await failReads(setup);
      const handle = setup.client.subject(subject).handle(drawerMemento);
      await handle.ready;
      expect(handle.value).toBe(drawerMemento.default);

      handle.update(change);
      await expect(handle.flush()).rejects.toThrow('was not saved');
      reads.mockRestore();
      await expect(handle.flush()).rejects.toThrow('was not saved');
      expect(setup.persistence.snapshot()).toEqual([
        expect.objectContaining({ data: stored.data }),
      ]);

      await handle.reset();
      handle.update(change);
      await handle.flush();
      expect(JSON.parse(setup.persistence.snapshot()[0]!.data)).toEqual(change);
    });

    it('becomes ready, and refuses to save, when the store stops answering', async () => {
      const setup = await createSetup(cleanups);
      const failed = () => {
        throw new Error('database is locked');
      };
      const answer = deferred<null>();
      vi.spyOn(setup.persistence, 'getRow')
        .mockImplementationOnce(failed)
        .mockImplementation(() => answer.promise as never);
      const handle = setup.client.subject(subject).handle(drawerMemento);

      await handle.ready;
      handle.update(change);
      await expect(handle.flush()).rejects.toThrow('was not saved');
      await expect(handle.dispose()).rejects.toThrow('was not saved');
      answer.resolve(null);
    }, 15_000);

    it('saves once the store confirms that nothing is stored', async () => {
      const setup = await createSetup(cleanups);
      const reads = await failReads(setup);
      const handle = setup.client.subject(subject).handle(drawerMemento);
      await handle.ready;
      handle.update(change);
      await expect(handle.flush()).rejects.toThrow('was not saved');
      reads.mockRestore();
      await handle.flush();
      expect(JSON.parse(setup.persistence.snapshot()[0]!.data)).toEqual(change);
    });
  });

  it('debounces persistence and preserves value identity across the authoritative echo', async () => {
    vi.useFakeTimers();
    const setup = await createSetup(cleanups, { debounceMs: 50 });
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const handle = space.handle(drawerMemento);
    await readyWithFakeTimers(handle.ready);
    const observed: unknown[] = [];
    const disposeReaction = reaction(
      () => handle.value,
      (value) => observed.push(value)
    );

    const next = { version: '2' as const, open: true, height: 320 };
    handle.update(next);
    expect(handle.value).toBe(next);
    expect(setup.persistence.snapshot()).toEqual([]);

    await vi.advanceTimersByTimeAsync(50);

    expect(setup.persistence.snapshot()).toHaveLength(1);
    expect(handle.value).toBe(next);
    expect(observed).toEqual([next]);
    disposeReaction();
  });

  it('isolates reactions by memento id and subject', async () => {
    const setup = await createSetup(cleanups);
    const firstSpace = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const otherSpace = setup.client.subject(taskSubject({ taskId: 'task-2' }));
    const first = firstSpace.handle(drawerMemento);
    const sibling = firstSpace.handle(editorMemento);
    const other = otherSpace.handle(drawerMemento);
    await Promise.all([firstSpace.ready, otherSpace.ready]);
    const firstReaction = vi.fn();
    const siblingReaction = vi.fn();
    const otherReaction = vi.fn();
    const disposers = [
      reaction(() => first.value, firstReaction),
      reaction(() => sibling.value, siblingReaction),
      reaction(() => other.value, otherReaction),
    ];

    first.update({ version: '2', open: true, height: 300 });
    await first.flush();

    expect(firstReaction).toHaveBeenCalledTimes(1);
    expect(siblingReaction).not.toHaveBeenCalled();
    expect(otherReaction).not.toHaveBeenCalled();
    disposers.forEach((dispose) => dispose());
  });

  it('propagates reset to another renderer client', async () => {
    const setup = await createSetup(cleanups);
    const secondClient = new MementoClient(setup.wire.client, {
      registerBeforeUnload: false,
    });
    cleanups.push(() => secondClient.dispose());
    const first = setup.client.subject(taskSubject({ taskId: 'task-1' })).handle(drawerMemento);
    const second = secondClient.subject(taskSubject({ taskId: 'task-1' })).handle(drawerMemento);
    await Promise.all([first.ready, second.ready]);

    first.update({ version: '2', open: true, height: 300 });
    await first.flush();
    await waitFor(() => second.value.open);
    await first.reset();
    await waitFor(() => !second.value.open);

    expect(second.value).toBe(drawerMemento.default);
  });

  it('tracks whether persistent and transient handles have stored values', async () => {
    const setup = await createSetup(cleanups);
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const persistent = space.handle(drawerMemento);
    const transient = space.handle(transientMemento);
    await space.ready;

    expect(persistent.hasStoredValue).toBe(false);
    expect(transient.hasStoredValue).toBe(false);

    persistent.update({ version: '2', open: true, height: 10 });
    transient.update({ version: '2', open: true, height: 10 });
    expect(persistent.hasStoredValue).toBe(true);
    expect(transient.hasStoredValue).toBe(true);

    await persistent.reset();
    await transient.reset();
    expect(persistent.hasStoredValue).toBe(false);
    expect(transient.hasStoredValue).toBe(false);
  });

  it('keeps transient state in an LRU and never sends wire traffic', async () => {
    const setup = await createSetup(cleanups);
    const firstSpace = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const first = firstSpace.handle(transientMemento);
    first.update({ version: '2', open: true, height: 10 });
    await firstSpace.release();

    const secondSpace = setup.client.subject(taskSubject({ taskId: 'task-2' }));
    secondSpace.handle(transientMemento).update({ version: '2', open: true, height: 20 });
    await secondSpace.release();

    const reacquired = setup.client
      .subject(taskSubject({ taskId: 'task-1' }))
      .handle(transientMemento);
    expect(reacquired.value).toBe(transientMemento.default);
    expect(setup.persistence.snapshot()).toEqual([]);
  });

  it('reacquires a released subject space without losing transient state', async () => {
    const setup = await createSetup(cleanups);
    const subject = taskSubject({ taskId: 'task-1' });
    const firstSpace = setup.client.subject(subject);
    firstSpace.handle(transientMemento).update({ version: '2', open: true, height: 10 });
    await firstSpace.release();

    const secondSpace = setup.client.subject(subject);

    expect(secondSpace.handle(transientMemento).value).toEqual({
      version: '2',
      open: true,
      height: 10,
    });
  });

  it('resets pinned transient state when its subject is deleted', async () => {
    const setup = await createSetup(cleanups);
    const subject = taskSubject({ taskId: 'task-1' });
    const transient = setup.client.subject(subject).handle(transientMemento);
    transient.update({ version: '2', open: true, height: 10 });

    await setup.client.deleteBySubject(subject);

    expect(transient.value).toBe(transientMemento.default);
  });

  it('does not resurrect a pending write after deleting its subject', async () => {
    vi.useFakeTimers();
    const setup = await createSetup(cleanups, { debounceMs: 50 });
    const subject = taskSubject({ taskId: 'task-1' });
    const handle = setup.client.subject(subject).handle(drawerMemento);
    await readyWithFakeTimers(handle.ready);
    handle.update({ version: '2', open: true, height: 10 });

    await setup.client.deleteBySubject(subject);
    await vi.advanceTimersByTimeAsync(50);

    expect(setup.persistence.snapshot()).toEqual([]);
    expect(handle.value).toBe(drawerMemento.default);
  });

  it('does not resurrect a draft after reconciling an external subject deletion', async () => {
    vi.useFakeTimers();
    const setup = await createSetup(cleanups, { debounceMs: 50 });
    const subject = taskSubject({ taskId: 'task-1' });
    const space = setup.client.subject(subject);
    const handle = space.handle(drawerMemento);
    await readyWithFakeTimers(handle.ready);
    handle.update({ version: '2', open: true, height: 10 });

    const externalDelete = await setup.wire.client.deleteBySubject(subject);
    expect(externalDelete.success).toBe(true);
    await setup.client.deleteBySubject(subject);
    await space.release();
    await vi.advanceTimersByTimeAsync(50);

    expect(setup.persistence.snapshot()).toEqual([]);
  });

  it('flushes a debounced dirty write while releasing its remote member', async () => {
    vi.useFakeTimers();
    const setup = await createSetup(cleanups, { debounceMs: 50 });
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const handle = space.handle(drawerMemento);
    await readyWithFakeTimers(handle.ready);

    handle.update({ version: '2', open: true, height: 320 });
    const release = space.release();
    await vi.advanceTimersByTimeAsync(50);
    await release;

    expect(setup.persistence.snapshot()).toHaveLength(1);
  });

  it('flushes beforeunload writes while the client is disposing members', async () => {
    const setup = await createSetup(cleanups, { debounceMs: 50 });
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const handle = space.handle(drawerMemento);
    await handle.ready;

    handle.update({ version: '2', open: true, height: 320 });
    const beforeUnload = (setup.client as unknown as { beforeUnload(): void }).beforeUnload;
    beforeUnload();
    await setup.client.dispose();

    expect(setup.persistence.snapshot()).toHaveLength(1);
  });

  it('deletes all persisted and transient mementos', async () => {
    const setup = await createSetup(cleanups);
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const persisted = space.handle(drawerMemento);
    const transient = space.handle(transientMemento);
    await persisted.ready;
    persisted.update({ version: '2', open: true, height: 10 });
    transient.update({ version: '2', open: true, height: 20 });
    await persisted.flush();

    await expect(setup.client.deleteAll()).resolves.toBe(1);

    // Persisted invalidation arrives via a poke-driven refetch, so it is async.
    await waitFor(() => persisted.value === drawerMemento.default);
    expect(persisted.value).toBe(drawerMemento.default);
    expect(transient.value).toBe(transientMemento.default);
    expect(setup.persistence.snapshot()).toEqual([]);
  });

  it('keeps reset state deleted through late flushes and hydrates a fresh client with defaults', async () => {
    vi.useFakeTimers();
    const setup = await createSetup(cleanups, { debounceMs: 50 });
    const subject = taskSubject({ taskId: 'task-1' });
    setup.persistence.upsert(
      { mementoId: drawerMemento.id, kind: subject.kind, key: subject.key },
      {
        version: '2',
        data: JSON.stringify({ version: '2', open: true, height: -1 }),
        updatedAt: 1,
      }
    );
    const space = setup.client.subject(subject);
    const drawer = space.handle(drawerMemento);
    const editor = space.handle(editorMemento);
    await readyWithFakeTimers(space.ready);
    expect(drawer.value.height).toBe(-1);
    drawer.update({ version: '2', open: true, height: -2 });
    editor.update({ version: '2', open: true, height: -3 });

    await setup.client.deleteAll();
    // The renderer flushes on beforeunload; releasing handles also flushes them.
    await setup.client.flush();
    await space.release();
    await vi.advanceTimersByTimeAsync(50);
    expect(setup.persistence.snapshot()).toEqual([]);

    const nextClient = new MementoClient(setup.wire.client, { registerBeforeUnload: false });
    try {
      const nextSpace = nextClient.subject(subject);
      const nextDrawer = nextSpace.handle(drawerMemento);
      const nextEditor = nextSpace.handle(editorMemento);
      await readyWithFakeTimers(nextSpace.ready);
      expect(nextDrawer.value).toEqual(drawerMemento.default);
      expect(nextEditor.value).toEqual(editorMemento.default);
    } finally {
      await nextClient.dispose();
    }
  });

  it('attempts every handle when a flush fails', async () => {
    const setup = await createSetup(cleanups);
    const firstError = new Error('first');
    const secondError = new Error('second');
    const first = { flush: vi.fn().mockRejectedValue(firstError) };
    const second = { flush: vi.fn().mockRejectedValue(secondError) };
    const handles = (
      setup.client as unknown as {
        persistentHandles: Set<{ flush(): Promise<void> }>;
      }
    ).persistentHandles;
    handles.add(first);
    handles.add(second);

    let error: unknown;
    try {
      await setup.client.flush();
    } catch (caught) {
      error = caught;
    } finally {
      handles.delete(first);
      handles.delete(second);
    }

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([firstError, secondError]);
    expect(first.flush).toHaveBeenCalledOnce();
    expect(second.flush).toHaveBeenCalledOnce();
  });

  it('resets after a failed write and saves a later value during dispose', async () => {
    const setup = await createSetup(cleanups);
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const handle = space.handle(drawerMemento);
    await handle.ready;
    const originalUpsert = setup.persistence.upsert.bind(setup.persistence);
    let failNext = true;
    vi.spyOn(setup.persistence, 'upsert').mockImplementation((...args) => {
      if (failNext) {
        failNext = false;
        throw new Error('disk full');
      }
      return originalUpsert(...args);
    });

    handle.update({ version: '2', open: true, height: 10 });
    await expect(handle.flush()).rejects.toThrow('disk full');
    await handle.reset();
    expect(handle.value).toEqual(drawerMemento.default);

    handle.update({ version: '2', open: true, height: 20 });
    await handle.dispose();
    expect(setup.persistence.snapshot()[0]?.data).toBe(
      JSON.stringify({ version: '2', open: true, height: 20 })
    );
  });

  it('resets while a failing write is still running', async () => {
    const setup = await createSetup(cleanups);
    const handle = setup.client.subject(taskSubject({ taskId: 'task-1' })).handle(drawerMemento);
    await handle.ready;
    const write = deferred<void>();
    const state = handle as unknown as { activeWrite?: Promise<void> };
    state.activeWrite = write.promise;

    const reset = handle.reset();
    write.reject(new Error('disk full'));

    await expect(reset).resolves.toBeUndefined();
    state.activeWrite = undefined;
    expect(handle.value).toEqual(drawerMemento.default);
  });

  it('disposes the client after one failed write and retries the flush', async () => {
    const setup = await createSetup(cleanups);
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const handle = space.handle(drawerMemento);
    await handle.ready;
    handle.update({ version: '2', open: true, height: 10 });
    const flush = vi
      .spyOn(handle, 'flush')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValue(undefined);

    await expect(setup.client.dispose()).resolves.toBeUndefined();
    expect(flush).toHaveBeenCalledTimes(3);
  });

  it('sanitizes only after dependencies load and does not persist repairs', async () => {
    const setup = await createSetup(cleanups);
    const space = setup.client.subject(taskSubject({ taskId: 'task-1' }));
    const raw = space.handle(transientMemento);
    raw.update({ version: '2', open: true, height: 10 });
    const dependencies = observable.box<Set<number> | undefined>(undefined, {
      deep: false,
    });
    const sanitized = sanitizedMemento(raw, {
      deps: () => dependencies.get(),
      sanitize: (value, ids) => (ids.has(value.height) ? value : { ...value, height: 0 }),
    });
    const values: number[] = [];
    const disposeAutorun = autorun(() => values.push(sanitized.value.height));

    runInAction(() => dependencies.set(new Set()));
    runInAction(() => dependencies.set(new Set()));

    expect(values).toEqual([10, 0]);
    expect(raw.value.height).toBe(10);
    expect(setup.persistence.snapshot()).toEqual([]);
    disposeAutorun();
  });
});
