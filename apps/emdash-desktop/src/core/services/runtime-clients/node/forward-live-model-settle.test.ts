import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import {
  defineContract,
  liveModel,
  liveState,
  mutation,
  type LiveModelProvider,
} from '@emdash/wire/rpc';
import { cell, expose, pin, remote, snapshot } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { forwardModelMutation } from './forward-live-model';

const contract = defineContract({
  model: liveModel({
    key: z.object({ id: z.string() }),
    states: { items: liveState({ data: z.object({ items: z.array(z.string()) }) }) },
    mutations: {
      add: mutation({ input: z.object({ item: z.string() }), data: z.void(), error: z.never() }),
    },
  }),
});

type Harness = Awaited<ReturnType<typeof createHarness>>;
let harness: Harness | undefined;

/** Worker-hosted model -> main-process passthrough -> renderer-style replica. */
async function createHarness(clock: ManualClock) {
  const items = cell({ items: [] as string[] });
  const workerProvider = expose(
    contract.model,
    { items },
    {
      mutations: {
        add: async (context) => {
          const revision = items.update(
            (previous) => ({ items: [...previous.items, context.input.item] }),
            { mutationIds: [context.mutationId] }
          );
          await context.observed('items', revision);
          return ok(undefined);
        },
      },
    }
  );
  const worker = createTestWire(contract, { model: workerProvider });

  const mainProvider: LiveModelProvider<typeof contract.model> = {
    kind: 'liveModelProvider',
    contract: contract.model,
    resolveState: (key, name) => worker.client.model.state(key, name).asLiveSource(),
    runMutation: (name, envelope) =>
      forwardModelMutation(worker.client.model, contract.model, name, envelope, envelope.key),
  };
  const main = createTestWire(contract, { model: mainProvider });

  const scope = createScope({ label: 'renderer' });
  const renderer = remote(contract.model, main.client.model, { scope, clock });
  const member = renderer({ id: 'one' });
  pin(scope, Object.values(member.states));
  await member.states.items.refresh();

  return {
    member,
    async dispose() {
      await renderer.dispose();
      await scope.dispose();
      await main.dispose();
      await worker.dispose();
    },
  };
}

/** Resolves `promise` without letting manual time pass; `pending` when it is still waiting. */
async function settleWithoutTime<T>(promise: Promise<T>): Promise<T | 'pending'> {
  let outcome: { value: T } | undefined;
  void promise.then((value) => (outcome = { value }));
  for (let turn = 0; turn < 50 && !outcome; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  return outcome ? outcome.value : 'pending';
}

afterEach(async () => {
  await harness?.dispose();
  harness = undefined;
});

describe('forwarded live-model mutation settling', () => {
  it('settles promptly after the renderer refreshed the state', async () => {
    const clock = createManualClock(0);
    harness = await createHarness(clock);
    const { member } = harness;

    const first = await member.mutations.add({ item: 'a' });
    expect(await settleWithoutTime(first.settled)).toBeUndefined();
    expect(first.result).toMatchObject({ success: true });
    expect(first.result.success && first.result.data.settled).not.toBe(false);

    await member.states.items.refresh();

    const second = await settleWithoutTime(member.mutations.add({ item: 'b' }));
    if (second === 'pending') {
      await clock.advanceBy(15_000);
      throw new Error('the second mutation did not settle without waiting for the timeout');
    }
    expect(second.result.success && second.result.data.settled).not.toBe(false);
    expect(await settleWithoutTime(second.settled)).toBeUndefined();
    expect(snapshot(member.states.items).value?.items).toEqual(['a', 'b']);
  });
});
