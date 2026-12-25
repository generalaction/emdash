import type { Unsubscribe } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LiveSnapshot, LiveSource, LiveUpdate } from '../../api/channel';
import { connect } from '../../api/connect';
import type { Controller } from '../../api/controller';
import { defineContract, liveJob } from '../../api/define';
import { serve } from '../../api/serve';
import { memoryTransportPair } from '../../api/transports/memory';
import { LiveLogSource } from '../log/source';
import { LiveStateSource } from '../state/source';
import { ReplicaJob } from './job';
import { ReplicaLog } from './log';
import { ReplicaState } from './state';

// #3498: a replica whose own first snapshot fails while its attach succeeds is never seeded by its
// owner. It must still end current through a resync, as on main: started by the next update, or at
// once if updates were already held when the snapshot failed. Its `ready` still rejects.

const api = defineContract({
  build: liveJob({
    input: z.object({}),
    progress: z.object({ step: z.number() }),
    result: z.object({ steps: z.number() }),
    error: z.object({ message: z.string() }),
  }),
});

type Source = {
  snapshot(): LiveSnapshot<unknown>;
  subscribe(cb: (update: LiveUpdate) => void): Unsubscribe;
};

async function settle(): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Serves `source` on one topic; its first snapshot fails once `failFirst` resolves. */
function wireFor(source: Source, failFirst: Promise<void>) {
  let snapshots = 0;
  const served: LiveSource = {
    async snapshot() {
      snapshots += 1;
      if (snapshots === 1) {
        await failFirst;
        throw new Error('first snapshot failed');
      }
      return source.snapshot();
    },
    subscribe: (cb) => source.subscribe(cb),
  };
  const pair = memoryTransportPair();
  const controller: Controller = {
    call: async () => undefined,
    resolveLive: () => served,
    acquireLive: () => ({ ready: async () => served, release: async () => {} }),
  };
  const stop = serve(pair.right, controller);
  const connection = connect(pair.left, { callTimeoutMs: 0 });
  const handle = {
    topic: 'topic',
    snapshot: () => connection.snapshot('topic'),
    attach: (push: (update: LiveUpdate) => void, options: never) =>
      connection.attach('topic', push, options),
  };
  return {
    handle,
    snapshots: () => snapshots,
    dispose() {
      connection.dispose();
      stop();
    },
  };
}

type Case = {
  name: string;
  source(): { source: Source; publish(): void; matches(replica: unknown): boolean };
  replica(handle: ReturnType<typeof wireFor>['handle']): {
    ready: Promise<void>;
    dispose(): Promise<void>;
  };
};

const cases: Case[] = [
  {
    name: 'ReplicaState',
    source() {
      const state = new LiveStateSource({ n: 0 }, 1_000);
      return {
        source: state,
        publish: () =>
          state.produce((draft) => {
            draft.n += 1;
          }),
        matches: (replica) =>
          JSON.stringify((replica as ReplicaState<unknown>).current()) ===
          JSON.stringify(state.snapshot().data),
      };
    },
    replica: (handle) => new ReplicaState(handle as never),
  },
  {
    name: 'ReplicaLog',
    source() {
      const log = new LiveLogSource({ generation: 1_000 });
      log.append('seed;');
      let n = 0;
      return {
        source: log,
        publish: () => log.append(`chunk${(n += 1)};`),
        matches: (replica) => (replica as ReplicaLog).text() === log.snapshot().data.text,
      };
    },
    replica: (handle) => new ReplicaLog(handle as never),
  },
  {
    name: 'ReplicaJob',
    source() {
      const job = new LiveStateSource<{
        status: 'running';
        startedAt: number;
        progress: { step: number }[];
        progressCount: number;
      }>({ status: 'running', startedAt: 1, progress: [], progressCount: 0 }, 1_000);
      return {
        source: job,
        publish: () =>
          job.produce((draft) => {
            draft.progress.push({ step: draft.progressCount + 1 });
            draft.progressCount += 1;
          }),
        matches: (replica) =>
          JSON.stringify((replica as ReplicaJob).getState()) ===
          JSON.stringify(job.snapshot().data),
      };
    },
    replica: (handle) => new ReplicaJob({ def: api.build, handle: () => handle } as never, 'job-1'),
  },
];

describe.each(cases)('$name whose first snapshot fails while its attach succeeds', (testCase) => {
  it('resyncs on the next update and ends equal to its source', async () => {
    const { source, publish, matches } = testCase.source();
    const wire = wireFor(source, Promise.resolve());
    const replica = testCase.replica(wire.handle);
    await expect(replica.ready).rejects.toThrow('first snapshot failed');
    await settle();
    expect(wire.snapshots()).toBe(1);
    publish();
    await settle();
    expect(wire.snapshots()).toBe(2);
    expect(matches(replica)).toBe(true);
    publish();
    await settle();
    expect(matches(replica)).toBe(true);
    await replica.dispose();
    wire.dispose();
  });

  it('resyncs at once when an update was already held when the snapshot failed', async () => {
    const { source, publish, matches } = testCase.source();
    const fail = deferred<void>();
    const wire = wireFor(source, fail.promise);
    const replica = testCase.replica(wire.handle);
    void replica.ready.catch(() => {});
    await settle();
    publish(); // delivered before the first snapshot fails: held
    await settle();
    fail.resolve();
    await expect(replica.ready).rejects.toThrow('first snapshot failed');
    await settle();
    // No further update is needed.
    expect(wire.snapshots()).toBe(2);
    expect(matches(replica)).toBe(true);
    await replica.dispose();
    wire.dispose();
  });

  it('starts nothing when disposed while the failing first snapshot is pending', async () => {
    const { source, publish } = testCase.source();
    const fail = deferred<void>();
    const wire = wireFor(source, fail.promise);
    const replica = testCase.replica(wire.handle);
    void replica.ready.catch(() => {});
    await settle();
    publish();
    await settle();
    await replica.dispose();
    fail.resolve();
    await settle();
    publish();
    await settle();
    expect(wire.snapshots()).toBe(1);
    wire.dispose();
  });
});
