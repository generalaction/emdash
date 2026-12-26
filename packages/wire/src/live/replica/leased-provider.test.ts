import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  connect,
  defineContract,
  encodeTopic,
  liveModel,
  liveState,
  memoryTransportPair,
  serve,
} from '../../rpc';
import { client } from '../../rpc/client';
import { createController } from '../../rpc/controller';
import { LiveStateSource } from '../state';
import type { LeasedLiveModelProvider } from './leased-provider';

const contract = defineContract({
  item: liveModel({
    key: z.object({ path: z.string() }),
    states: { value: liveState({ data: z.object({ count: z.number() }) }) },
  }),
});

function leasedProvider(
  ready: () => Promise<LiveStateSource<{ count: number }>>,
  release: () => Promise<void>
): LeasedLiveModelProvider<typeof contract.item> {
  return {
    kind: 'leasedLiveModelProvider',
    contract: contract.item,
    acquireState: () => ({ ready, release }),
    runMutation: async () => {
      throw new Error('no mutations');
    },
    dispose: async () => {},
  };
}

describe('LeasedLiveModelProvider', () => {
  it('acquires and releases a live source through the controller seam', async () => {
    const state = new LiveStateSource({ count: 1 }, 1000);
    const release = vi.fn(async () => {});
    const provider = leasedProvider(async () => state, release);
    const controller = createController(contract, { item: provider });
    const topic = encodeTopic(contract.item.states.value.id, { path: '/repo' });

    expect(controller.resolveLive(topic)).toBeNull();
    const lease = controller.acquireLive(topic);
    expect(lease).not.toBeNull();
    await expect(lease?.ready()).resolves.toBe(state);
    await lease?.release();
    expect(release).toHaveBeenCalledOnce();
  });

  it('releases snapshot leases after the response', async () => {
    const release = vi.fn(async () => {});
    const provider = leasedProvider(async () => new LiveStateSource({ count: 1 }), release);
    const pair = memoryTransportPair();
    const stop = serve(pair.right, createController(contract, { item: provider }));
    const remote = client(contract, connect(pair.left));

    try {
      await expect(remote.item.state({ path: '/repo' }, 'value').snapshot()).resolves.toMatchObject(
        {
          data: { count: 1 },
        }
      );
      expect(release).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it('retains attachment leases until detach', async () => {
    const release = vi.fn(async () => {});
    const state = new LiveStateSource({ count: 1 });
    const provider = leasedProvider(async () => state, release);
    const pair = memoryTransportPair();
    const stop = serve(pair.right, createController(contract, { item: provider }));
    const remote = client(contract, connect(pair.left));

    try {
      const detach = await remote.item.state({ path: '/repo' }, 'value').attach(() => {});
      expect(release).not.toHaveBeenCalled();
      await detach();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });
});
