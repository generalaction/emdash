import { ok } from '@emdash/shared';
import { deferred, waitFor } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { LiveSnapshot } from '../../api/channel';
import type { LiveClientHandle, LiveJobClientHandle } from '../../api/client';
import { defineContract, liveJob } from '../../api/define';
import { WireError } from '../../api/protocol';
import { createTestWire } from '../../testing';
import { type LiveJobContext } from '../job';
import { createLiveJobReplicaCache, ReplicaJob, type ReplicaJobState } from './job';
import { createPlainStore } from './store';

const api = defineContract({
  build: liveJob({
    input: z.object({ name: z.string() }),
    progress: z.object({ step: z.string() }),
    result: z.object({ artifact: z.string() }),
    error: z.object({ message: z.string() }),
  }),
});

type BuildInput = { name: string };
type BuildProgress = { step: string };
type BuildResult = { artifact: string };

describe('createLiveJobReplicaCache', () => {
  it('starts jobs and retains terminal state for later acquire calls', async () => {
    const gate = deferred<void>();
    const { contractClient } = setup(async (input, ctx) => {
      await gate.promise;
      ctx.progress({ step: 'compile' });
      return { artifact: `${input.name}.zip` };
    });
    const jobs = createLiveJobReplicaCache(api.build, contractClient.build, { lingerMs: 100 });
    const lease = await jobs.start({ name: 'desktop' });
    const running = await lease.ready();
    const progress: BuildProgress[] = [];
    running.onProgress((entry) => progress.push(entry));

    gate.resolve();
    await waitFor(() => progress.length === 1);
    await expect(running.result).resolves.toEqual({ artifact: 'desktop.zip' });
    await lease.release();

    const retainedLease = jobs.acquire(running.jobId);
    const retained = await retainedLease.ready();
    expect(retained.getState()).toMatchObject({
      status: 'succeeded',
      result: { artifact: 'desktop.zip' },
    });

    await retainedLease.release();
    await jobs.dispose();
  });

  it('writes job state through to a custom store', async () => {
    const { contractClient } = setup(async (input, ctx) => {
      ctx.progress({ step: 'compile' });
      return { artifact: `${input.name}.zip` };
    });
    const stores: Array<ReturnType<typeof createPlainStore<ReplicaJobState<typeof api.build>>>> =
      [];
    const jobs = createLiveJobReplicaCache(api.build, contractClient.build, {
      store: () => {
        const store = createPlainStore<ReplicaJobState<typeof api.build>>();
        stores.push(store);
        return store;
      },
    });
    const lease = await jobs.start({ name: 'stored' });
    const running = await lease.ready();

    await waitFor(() => running.getState()?.status === 'succeeded');
    expect(stores[0]?.current()).toMatchObject({
      status: 'succeeded',
      result: { artifact: 'stored.zip' },
    });

    await lease.release();
    await jobs.dispose();
  });

  it('serves job state through createController from the local replica', async () => {
    const { contractClient } = setup(async (input) => ({ artifact: `${input.name}.zip` }));
    const jobs = createLiveJobReplicaCache(api.build, contractClient.build);
    const downstream = createTestWire(api, { build: jobs }).client;

    const started = await downstream.build.start({ name: 'served' });
    const handle = downstream.build.handle(started.jobId);

    await waitFor(async () => (await handle.snapshot()).data.status === 'succeeded');
    expect((await handle.snapshot()).data).toMatchObject({
      status: 'succeeded',
      result: { artifact: 'served.zip' },
    });

    await jobs.dispose();
  });
});

describe('ReplicaJob attach failures', () => {
  it('handles a failed attach and still disposes cleanly', async () => {
    const attach = deferred<() => void>();
    const state = {
      status: 'running' as const,
      startedAt: 0,
      progress: [],
      progressCount: 0,
    };
    const snapshot: LiveSnapshot<typeof state> = {
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: state,
    };
    const handle = {
      topic: 'build:job-1',
      snapshot: async () => snapshot,
      attach: () => attach.promise,
      asLiveSource: () => ({
        snapshot: async () => snapshot,
        subscribe: async () => () => {},
      }),
    } as unknown as LiveClientHandle<typeof state>;
    const jobHandle = {
      kind: 'liveJobClientHandle' as const,
      def: api.build,
      start: async () => ({ jobId: 'job-1' }),
      cancel: async () => {},
      handle: () => handle,
    } as unknown as LiveJobClientHandle<typeof api.build>;
    const job = new ReplicaJob(jobHandle, 'job-1');

    await job.ready;
    attach.reject(new Error('attach failed'));
    await expect(job.result).rejects.toThrow('attach failed');
    await expect(job.dispose()).resolves.toBeUndefined();
  });

  it('fails a live job when reattach fails permanently', async () => {
    const state = {
      status: 'running' as const,
      startedAt: 0,
      progress: [],
      progressCount: 0,
    };
    const snapshot: LiveSnapshot<typeof state> = {
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: state,
    };
    const detach = vi.fn();
    let onReattachError: ((error: WireError, context: { retrying: boolean }) => void) | undefined;
    const handle = {
      topic: 'build:job-1',
      snapshot: async () => snapshot,
      attach: async (
        _push: (update: never) => void,
        options?: {
          onReattachError?: (error: WireError, context: { retrying: boolean }) => void;
        }
      ) => {
        onReattachError = options?.onReattachError;
        return detach;
      },
      asLiveSource: () => ({
        snapshot: async () => snapshot,
        subscribe: async () => () => {},
      }),
    } as unknown as LiveClientHandle<typeof state>;
    const jobHandle = {
      kind: 'liveJobClientHandle' as const,
      def: api.build,
      start: async () => ({ jobId: 'job-1' }),
      cancel: async () => {},
      handle: () => handle,
    } as unknown as LiveJobClientHandle<typeof api.build>;
    const job = new ReplicaJob(jobHandle, 'job-1');

    await job.ready;
    onReattachError?.(new WireError('HANDLER_ERROR', 'reattach failed'), { retrying: false });
    await expect(job.result).rejects.toThrow('reattach failed');
    await waitFor(() => detach.mock.calls.length === 1);
    await expect(job.dispose()).resolves.toBeUndefined();
  });
});

describe('createLiveJobReplicaCache with a result that carries a __proto__ key', () => {
  const looseApi = defineContract({
    build: liveJob({
      input: z.object({ name: z.string() }),
      progress: z.object({ step: z.string() }),
      result: z.looseObject({ artifact: z.string() }),
      error: z.object({ message: z.string() }),
    }),
  });

  it('mirrors the state downstream as a whole value without polluting or swapping prototypes', async () => {
    const upstream = createTestWire(looseApi, {
      build: {
        run: async () =>
          ok(
            JSON.parse('{"artifact":"x.zip","__proto__":{"isAdmin":true}}') as { artifact: string }
          ),
        toError: () => ({ message: 'failed' }),
      },
    }).client;
    const jobs = createLiveJobReplicaCache(looseApi.build, upstream.build);
    const downstream = createTestWire(looseApi, { build: jobs }).client;

    const started = await downstream.build.start({ name: 'served' });
    const handle = downstream.build.handle(started.jobId);
    await waitFor(async () => (await handle.snapshot()).data.status === 'succeeded');

    const final = (await handle.snapshot()).data;
    if (final.status !== 'succeeded') throw new Error(`expected succeeded, got ${final.status}`);
    const result = final.result as Record<string, unknown>;
    expect(result.artifact).toBe('x.zip');
    expect(result.isAdmin).toBeUndefined();
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
    await jobs.dispose();
  });
});

function setup(
  run: (input: BuildInput, ctx: LiveJobContext<BuildProgress>) => Promise<BuildResult> | BuildResult
) {
  const wire = createTestWire(api, {
    build: {
      run: async (input, ctx) => ok(await run(input as BuildInput, ctx)),
      toError: (error) => ({
        message: error instanceof Error ? error.message : String(error),
      }),
    },
  });
  return { contractClient: wire.client };
}
