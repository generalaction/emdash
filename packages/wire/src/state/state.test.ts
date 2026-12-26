import { createScope } from '@emdash/shared/concurrency';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LiveUpdate } from '../api/channel';
import type { LiveModelClientHandle } from '../api/client';
import { LiveStateSource } from '../live/state/source';
import { liveModel, liveState } from '../rpc';
import { flushStateTurn, observe, remote, snapshot } from './index';

describe('wire state primitives', () => {
  it('wraps a live model client as remote readable state', async () => {
    const contract = liveModel({
      key: z.object({ id: z.string() }),
      states: {
        value: liveState({ data: z.object({ count: z.number() }) }),
      },
      mutations: {},
    });
    const upstream = new LiveStateSource({ count: 1 });
    const scope = createScope();
    const client = {
      kind: 'liveModelClientHandle',
      def: contract,
      state: () => ({
        topic: 'test',
        snapshot: () => Promise.resolve(upstream.snapshot()),
        attach: async (push: (update: LiveUpdate) => void) => upstream.subscribe(push),
        asLiveSource: () => upstream,
      }),
      mutate: async () => {
        throw new Error('not implemented');
      },
    } as unknown as LiveModelClientHandle<typeof contract>;
    const model = remote(contract, client);
    const member = model({ id: 'one' });
    const seen: Array<number | undefined> = [];

    observe(member.states.value, (current) => seen.push(current.value?.count), { scope });
    await waitForValue(() => snapshot(member.states.value).value?.count, 1);
    upstream.replace({ count: 2 }, { mutationIds: ['m1'] });
    await flushAsync();
    flushStateTurn();

    expect(seen).toEqual([undefined, 1, 2]);
    expect(snapshot(member.states.value).mutationIds).toEqual(['m1']);
    await scope.dispose();
    await model.dispose();
  });
});

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function waitForValue<T>(readValue: () => T, expected: T): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await flushAsync();
    flushStateTurn();
    if (Object.is(readValue(), expected)) return;
  }
  expect(readValue()).toBe(expected);
}
