import { err, ok, type Serializable } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { emptyRetainedPresentation } from '#runtimes/acp/node/state/live-models';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { AcpRuntime } from './runtime';

const DELETED = 'deleted';
const KEPT = 'kept';

describe('ACP reconcile while conversations are deleted', () => {
  it('does not bring back a conversation deleted while the stored intents are read', async () => {
    const { runtime, intents, stored } = await setup([DELETED, KEPT]);
    const read = holdNextList(intents);
    const reconciling = runtime.reconcile();
    await read.started;

    expect(await runtime.terminateSession(DELETED)).toEqual(ok());
    read.release();
    await reconciling;

    expect(known(runtime)).toEqual([KEPT]);
    expect(stored()).toEqual([KEPT]);
    expect(runtime.getSessionState(DELETED)).toMatchObject({ lifecycle: 'closed' });
    expect(runtime.getSessionState(DELETED).suspended).toBeUndefined();
  });

  it.each([
    { position: 'being rewritten', order: [DELETED, KEPT], held: DELETED },
    { position: 'already rewritten', order: [DELETED, KEPT], held: KEPT },
    { position: 'not rewritten yet', order: [KEPT, DELETED], held: KEPT },
  ])('does not bring back a conversation deleted while $position', async ({ order, held }) => {
    const { runtime, intents, stored } = await setup(order);
    const write = holdNextSave(intents, held);
    const reconciling = runtime.reconcile();
    await write.started;

    const deleting = runtime.terminateSession(DELETED);
    await nextTask();
    write.release();
    expect(await deleting).toEqual(ok());
    expect(stored()).not.toContain(DELETED);
    await reconciling;

    expect(known(runtime)).toEqual([KEPT]);
    expect(stored()).toEqual([KEPT]);
  });

  it.each(['first', 'second'] as const)(
    'does not bring it back when overlapping reconciles end with the %s',
    async (last) => {
      const { runtime, intents, stored } = await setup([DELETED, KEPT]);
      const reads = { first: holdNextList(intents), second: holdNextList(intents) };
      const running = { first: runtime.reconcile(), second: runtime.reconcile() };
      await Promise.all([reads.first.started, reads.second.started]);
      const earlier = last === 'first' ? 'second' : 'first';

      expect(await runtime.terminateSession(DELETED)).toEqual(ok());
      reads[earlier].release();
      await running[earlier];
      expect(known(runtime)).toEqual([KEPT]);
      reads[last].release();
      await running[last];

      expect(known(runtime)).toEqual([KEPT]);
      expect(stored()).toEqual([KEPT]);
    }
  );

  it.each(['attach', 'start'] as const)(
    'cancels a waiting %s when its conversation is deleted',
    async (kind) => {
      const { runtime, intents, h, stored } = await setup([DELETED, KEPT]);
      const read = holdNextList(intents);
      const reconciling = runtime.reconcile();
      await read.started;
      const input = makeStartInput({ conversationId: DELETED, sessionId: 'saved' });
      const opening =
        kind === 'attach' ? runtime.attachSession(input) : runtime.startSession(input, 'resume');

      expect(await runtime.terminateSession(DELETED)).toEqual(ok());
      read.release();
      await reconciling;

      expect(await opening).toMatchObject({ success: false, error: { type: 'invalid_state' } });
      expect(h.agent.loadSession).not.toHaveBeenCalled();
      expect(known(runtime)).toEqual([KEPT]);
      expect(stored()).toEqual([KEPT]);
    }
  );

  it.each(['attach', 'start'] as const)(
    'deletes a conversation at any moment of its %s',
    async (kind) => {
      for (let steps = 0; steps < 25; steps += 1) {
        const { runtime, stored } = await setup([DELETED, KEPT]);
        await runtime.reconcile();
        const input = makeStartInput({ conversationId: DELETED, sessionId: 'saved' });
        const opening =
          kind === 'attach' ? runtime.attachSession(input) : runtime.startSession(input, 'resume');
        for (let step = 0; step < steps; step += 1) await Promise.resolve();
        expect(await runtime.terminateSession(DELETED)).toEqual(ok());
        await opening;
        await nextTask();
        expect(known(runtime), `after ${steps} steps`).toEqual([KEPT]);
        expect(stored(), `after ${steps} steps`).toEqual([KEPT]);
      }
    }
  );

  it('does not bring back an open conversation deleted during a later reconcile', async () => {
    const { runtime, intents, stored } = await setup([DELETED, KEPT]);
    await runtime.reconcile();
    const input = makeStartInput({ conversationId: DELETED, sessionId: 'saved' });
    expect((await runtime.startSession(input, 'resume')).success).toBe(true);
    const read = holdNextList(intents);
    const reconciling = runtime.reconcile();
    await read.started;

    expect(await runtime.terminateSession(DELETED)).toEqual(ok());
    expect(stored()).toEqual([KEPT]);
    read.release();
    await reconciling;

    expect(known(runtime)).toEqual([KEPT]);
    expect(stored()).toEqual([KEPT]);
  });

  it('keeps a conversation opened during a later reconcile active', async () => {
    const { runtime, intents } = await setup([KEPT]);
    await runtime.reconcile();
    const read = holdNextList(intents);
    const reconciling = runtime.reconcile();
    await read.started;
    const input = makeStartInput({ conversationId: KEPT, sessionId: 'saved' });
    expect((await runtime.startSession(input, 'resume')).success).toBe(true);
    read.release();
    await reconciling;

    expect(runtime.manager.inspect()).toMatchObject({ retained: [KEPT], indexedSuspended: [] });
    expect(peek(runtime.manager.sessionsList.states.list)[KEPT]).toMatchObject({
      lifecycle: 'ready',
    });
    await vi.waitFor(() => expect(intents.snapshot()[0]).toMatchObject({ status: 'active' }));
  });

  it('keeps a conversation whose stored intent could not be removed', async () => {
    const { runtime, intents, stored } = await setup([DELETED, KEPT]);
    const read = holdNextList(intents);
    const reconciling = runtime.reconcile();
    await read.started;
    vi.spyOn(intents, 'remove').mockResolvedValueOnce(err({ type: 'io', message: 'disk full' }));

    expect(await runtime.terminateSession(DELETED)).toMatchObject({
      success: false,
      error: { type: 'intent_persistence_failed' },
    });
    read.release();
    await reconciling;
    expect(known(runtime)).toEqual([DELETED, KEPT]);

    expect(await runtime.terminateSession(DELETED)).toEqual(ok());
    expect(known(runtime)).toEqual([KEPT]);
    expect(stored()).toEqual([KEPT]);
  });

  it('restores and resumes the conversations that were not deleted', async () => {
    const { runtime, h, intents } = await setup([DELETED, KEPT]);
    await runtime.reconcile();
    expect(known(runtime)).toEqual([DELETED, KEPT]);
    expect(intents.snapshot().map((intent) => intent.status)).toEqual(['suspended', 'suspended']);
    const input = makeStartInput({ conversationId: KEPT, sessionId: 'saved' });
    expect(await runtime.startSession(input, 'resume')).toEqual(ok({ sessionId: 'saved' }));
    expect(h.agent.loadSession).toHaveBeenCalledOnce();
  });
});

type Intents = ReturnType<typeof createMemorySessionIntentStore>;

/** Stores each conversation as active, as a crash leaves it, so reconcile rewrites it. */
async function setup(conversationIds: readonly string[]) {
  const intents = createMemorySessionIntentStore();
  for (const conversationId of conversationIds) {
    await intents.saveActive({
      conversationId,
      sessionId: 'saved',
      payload: {
        ...makeStartInput({ conversationId, sessionId: 'saved' }),
        version: '1',
        configured: { options: {} },
        presentation: emptyRetainedPresentation({ options: {} }),
      } as unknown as Serializable,
    });
  }
  const h = makeAcpHarness({ intents });
  const runtime = new AcpRuntime(h.deps);
  onTestFinished(() => runtime.dispose());
  const stored = () => intents.snapshot().map((intent) => intent.conversationId);
  return { runtime, intents, h, stored };
}

/** The next list() reads the store at once but answers only after `release`. */
function holdNextList(intents: Intents) {
  const list = intents.list.bind(intents);
  const started = deferred<void>();
  const released = deferred<void>();
  const spy = vi.isMockFunction(intents.list) ? vi.mocked(intents.list) : vi.spyOn(intents, 'list');
  spy.mockImplementationOnce(async () => {
    const listed = await list();
    started.resolve();
    await released.promise;
    return listed;
  });
  onTestFinished(() => released.resolve());
  return { started: started.promise, release: () => released.resolve() };
}

/** The next save of `conversationId` reaches the store only after `release`. */
function holdNextSave(intents: Intents, conversationId: string) {
  const saveActive = intents.saveActive.bind(intents);
  const started = deferred<void>();
  const released = deferred<void>();
  vi.spyOn(intents, 'saveActive').mockImplementation(async (input) => {
    if (input.conversationId === conversationId) {
      started.resolve();
      await released.promise;
    }
    return saveActive(input);
  });
  onTestFinished(() => released.resolve());
  return { started: started.promise, release: () => released.resolve() };
}

/** Every conversation the runtime still knows, checked to be the ones it lists. */
function known(runtime: AcpRuntime): string[] {
  const { retained, indexedSuspended } = runtime.manager.inspect();
  const ids = [...retained, ...indexedSuspended].sort();
  expect(Object.keys(peek(runtime.manager.sessionsList.states.list)).sort()).toEqual(ids);
  return ids;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
