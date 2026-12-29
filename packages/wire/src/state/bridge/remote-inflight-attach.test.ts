import { ok } from '@emdash/shared';
import { createScope, describeScope, type ScopeDescription } from '@emdash/shared/concurrency';
import { createManualClock, deferred, type Deferred } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  client,
  connect,
  createController,
  defineContract,
  liveModel,
  liveState,
  memoryTransportPair,
  mutation,
  serve,
} from '../../rpc';
import { cell, peek, snapshot, type Cell } from '../core';
import { recordSnapshots, settleAsync } from '../testing';
import { expose } from './expose';
import { remote } from './remote';

const api = defineContract({
  counter: liveModel({
    key: z.object({ id: z.string() }),
    states: { value: liveState({ data: z.object({ count: z.number() }) }) },
    mutations: {
      increment: mutation({
        input: z.object({ by: z.number() }),
        data: z.void(),
        error: z.never(),
      }),
    },
  }),
});

type Count = { count: number };

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown): void => void unhandled.push(reason);

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  await settle();
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

/** A member whose upstream answers each attachment when the test says so. */
function setup() {
  const base = cell<Count>({ count: 1 });
  /** One per attachment the upstream has seen, in order. */
  const attaches: Array<Deferred<Cell<Count>>> = [];
  const topics = { attached: 0, detached: 0 };
  let mutationRuns = 0;
  const provider = expose(
    api.counter,
    {
      value: () => {
        const answer = deferred<Cell<Count>>();
        attaches.push(answer);
        return answer.promise;
      },
    },
    {
      mutations: {
        async increment(context) {
          mutationRuns += 1;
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
  const pair = memoryTransportPair();
  const controller = createController(api, { counter: provider });
  const stopServing = serve(pair.right, controller, {
    instrumentation: {
      topicAttach: () => void (topics.attached += 1),
      topicDetach: () => void (topics.detached += 1),
    },
  });
  const scope = createScope();
  const clock = createManualClock();
  const model = remote(api.counter, client(api, connect(pair.left)).counter, {
    scope,
    clock,
    lingerMs: 5,
  });
  const member = model({ id: 'one' });
  const recorded = recordSnapshots(member.states.value);

  return {
    base,
    attaches,
    topics,
    model,
    member,
    mutationRuns: () => mutationRuns,
    shown: () => snapshot(member.states.value),
    /** Attachments the member holds, which the upstream cannot tell apart (they share a lease). */
    held: () => countScopes(describeScope(scope), 'attachment'),
    /** Drops the only observer and lets the member's linger run out. */
    async evict() {
      await recorded.dispose();
      await clock.advanceBy(5);
      expect(model.peekMember({ id: 'one' })).toBeUndefined();
    },
    statuses: () => recorded.snapshots.map((current) => current.status),
    async fail(index: number, message: string) {
      attaches[index]!.reject(new Error(message));
      await settle();
    },
    async succeed(index: number) {
      attaches[index]!.resolve(base);
      await settle();
    },
    async dispose() {
      await recorded.dispose();
      await scope.dispose();
      stopServing();
      pair.disconnect();
      await provider.dispose();
    },
  };
}

describe('remote member calls that join an attachment in flight', () => {
  it('recovers a refresh with one retry when the attachment it joined fails', async () => {
    const test = setup();
    await settle();
    const refreshed = outcome(test.member.states.value.refresh());
    expect(test.attaches).toHaveLength(1);

    await test.fail(0, 'host unreachable');
    expect(test.attaches).toHaveLength(2);
    expect(test.shown().status).toBe('loading');

    await test.succeed(1);
    expect(await refreshed).toBe('resolved');
    expect(test.shown()).toMatchObject({ status: 'live', value: { count: 1 } });
    expect(test.attaches).toHaveLength(2);
    expect(test.statuses().at(-1)).toBe('live');

    // Attached, not only refreshed: a later upstream change arrives by itself.
    test.base.set({ count: 5 });
    await settle();
    expect(test.shown().value).toEqual({ count: 5 });
    await test.dispose();
  });

  it('completes a mutation, sent once, when the attachment it joined fails', async () => {
    const test = setup();
    await settle();
    const mutated = test.member.mutations.increment({ by: 2 });
    mutated.catch(() => {});

    await test.fail(0, 'host unreachable');
    expect(test.attaches).toHaveLength(2);
    expect(test.mutationRuns()).toBe(0);

    await test.succeed(1);
    const invocation = await mutated;
    expect(invocation.result.success).toBe(true);
    await invocation.settled;
    expect(test.mutationRuns()).toBe(1);
    expect(test.shown()).toMatchObject({ status: 'live', value: { count: 3 } });
    expect(test.attaches).toHaveLength(2);
    await test.dispose();
  });

  it('shares one retry between every call that joined the failed attachment', async () => {
    const test = setup();
    await settle();
    const calls = [
      test.member.states.value.refresh(),
      test.member.mutations.increment({ by: 1 }),
      test.member.states.value.refresh(),
      test.member.mutations.increment({ by: 10 }),
      test.member.states.value.refresh(),
    ].map(outcome);

    await test.fail(0, 'host unreachable');
    expect(test.attaches).toHaveLength(2);
    expect(test.held()).toBe(1);

    await test.succeed(1);
    expect(test.held()).toBe(1);
    expect(await Promise.all(calls)).toEqual(calls.map(() => 'resolved'));
    expect(test.attaches).toHaveLength(2);
    expect(test.mutationRuns()).toBe(2);
    expect(test.shown()).toMatchObject({ status: 'live', value: { count: 12 } });
    await test.dispose();
  });

  it('fails with the retry when it fails too, and recovers on a later refresh', async () => {
    const test = setup();
    await settle();
    const calls = [
      test.member.states.value.refresh(),
      test.member.mutations.increment({ by: 1 }),
      test.member.states.value.refresh(),
    ].map(outcome);

    await test.fail(0, 'first failure');
    await test.fail(1, 'second failure');
    for (const result of await Promise.all(calls)) expect(result).toContain('second failure');
    await settle();
    expect(test.attaches).toHaveLength(2);
    expect(test.mutationRuns()).toBe(0);
    expect(test.shown().status).toBe('error');
    expect(String(test.shown().error)).toContain('second failure');

    const later = outcome(test.member.states.value.refresh());
    await settle();
    expect(test.attaches).toHaveLength(3);
    await test.succeed(2);
    expect(await later).toBe('resolved');
    expect(test.shown()).toMatchObject({ status: 'live', value: { count: 1 } });
    await test.dispose();
  });

  it('retries for a call that joined the retry, without holding back the first caller', async () => {
    const test = setup();
    await settle();
    const first = outcome(test.member.states.value.refresh());
    await test.fail(0, 'first failure');
    const second = outcome(test.member.states.value.refresh());

    await test.fail(1, 'second failure');
    expect(await first).toContain('second failure');
    expect(test.attaches).toHaveLength(3);
    await test.succeed(2);
    expect(await second).toBe('resolved');
    expect(test.shown().status).toBe('live');
    await test.dispose();
  });

  it('does not retry a failed attachment nobody is waiting for', async () => {
    const test = setup();
    await settle();
    await test.fail(0, 'host unreachable');
    expect(test.attaches).toHaveLength(1);
    expect(test.shown().status).toBe('error');

    // Already failed: the call attaches again itself, once, and that attachment is its retry.
    const failing = outcome(test.member.states.value.refresh());
    await settle();
    await test.fail(1, 'still unreachable');
    expect(await failing).toContain('still unreachable');
    expect(test.attaches).toHaveLength(2);

    const recovering = outcome(test.member.states.value.refresh());
    await settle();
    await test.succeed(2);
    expect(await recovering).toBe('resolved');
    expect(test.attaches).toHaveLength(3);
    expect(test.shown().status).toBe('live');
    await test.dispose();
  });

  it('does not attach again when the attachment it joined succeeds', async () => {
    const test = setup();
    await settle();
    const joined = outcome(test.member.states.value.refresh());
    await test.succeed(0);
    expect(await joined).toBe('resolved');
    await test.member.states.value.refresh();
    expect(test.attaches).toHaveLength(1);
    expect(test.topics.attached).toBe(1);
    expect(test.shown()).toMatchObject({ status: 'live', value: { count: 1 } });
    expect(peek(test.base)).toEqual({ count: 1 });
    expect(test.statuses()).not.toContain('error');
    await test.dispose();
    await settle();
    expect(test.topics.detached).toBe(1);
  });

  it.each([
    { during: 'the attachment', failures: 0, answer: 'fail' as const },
    { during: 'the attachment', failures: 0, answer: 'succeed' as const },
    { during: 'the retry', failures: 1, answer: 'fail' as const },
    { during: 'the retry', failures: 1, answer: 'succeed' as const },
  ])(
    'stops cleanly when disposed during $during (upstream answers later: $answer)',
    async ({ failures, answer }) => {
      const test = setup();
      await settle();
      const calls = [
        test.member.states.value.refresh(),
        test.member.mutations.increment({ by: 1 }),
      ].map(outcome);
      for (let index = 0; index < failures; index += 1) await test.fail(index, 'unreachable');
      expect(test.attaches).toHaveLength(failures + 1);

      const disposed = test.model.dispose();
      await settle();
      await test[answer](failures, 'too late');
      await disposed;
      for (const result of await Promise.all(calls)) expect(result).not.toBe('resolved');
      await settle();
      expect(test.attaches).toHaveLength(failures + 1);
      expect(test.mutationRuns()).toBe(0);
      expect(test.topics.detached).toBe(test.topics.attached);
      expect(test.held()).toBe(0);
      await test.dispose();
    }
  );

  it('does not attach again for a member evicted while the attachment was in flight', async () => {
    const test = setup();
    await settle();
    const refreshed = outcome(test.member.states.value.refresh());
    const mutated = outcome(test.member.mutations.increment({ by: 1 }));
    await test.evict();

    await test.fail(0, 'host unreachable');
    expect(await refreshed).toContain('host unreachable');
    expect(await mutated).toContain('host unreachable');
    expect(test.attaches).toHaveLength(1);
    expect(test.held()).toBe(0);
    await test.dispose();
  });
});

/** 'resolved', or the message it rejected with. Handles the rejection from the start. */
function outcome(call: Promise<unknown>): Promise<string> {
  return call.then(
    () => 'resolved',
    (error: unknown) => `rejected: ${String(error)}`
  );
}

function countScopes(scope: ScopeDescription, label: string): number {
  const own = scope.label === label ? 1 : 0;
  return scope.children.reduce((total, child) => total + countScopes(child, label), own);
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await settleAsync(4);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
