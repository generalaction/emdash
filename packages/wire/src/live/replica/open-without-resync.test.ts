import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LiveSnapshot, LiveSource, LiveUpdate } from '../../api/channel';
import { defineContract, liveJob, liveLog, liveModel, liveState } from '../../api/define';
import type { WireInstrumentation, WireResyncEvent } from '../../api/instrumentation';
import { expose } from '../../state/bridge/expose';
import { cell } from '../../state/core';
import { createTestWire } from '../../testing';
import type { LiveJobContext } from '../job';
import { LiveLogSource } from '../log';
import { createLiveJobReplicaCache, ReplicaJob } from './job';
import type { LeasedLiveModelProvider } from './leased-provider';
import { createLiveLogReplicaCache } from './log';
import type { LiveModelProvider } from './provider';
import { createLiveModelReplicaCache } from './replica';

// #3498: opening a live state, log or job must not resync when no frame was lost. Everything
// here runs through the real serve/connect, replica and follower classes, directly and through
// an asLiveSource() passthrough between two test wires.

const projectState = z.object({ kind: z.string() });
const api = defineContract({
  project: liveModel({
    key: z.object({ id: z.string() }),
    states: { state: liveState({ data: projectState }) },
  }),
  output: liveLog({ key: z.object({ id: z.string() }) }),
  build: liveJob({
    input: z.object({}),
    progress: z.object({ step: z.number() }),
    result: z.object({ steps: z.number() }),
    error: z.object({ message: z.string() }),
  }),
});
type ProjectState = z.infer<typeof projectState>;

const noJob = {
  run: async () => ok({ steps: 0 }),
  toError: () => ({ message: 'unused' }),
};
const noProject: LiveModelProvider<typeof api.project> = {
  kind: 'liveModelProvider',
  contract: api.project,
  resolveState: () => null,
  runMutation: async () => {
    throw new Error('no mutations');
  },
};

async function turns(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

function recordResyncs() {
  const resyncs: WireResyncEvent[] = [];
  const instrumentation: WireInstrumentation = { resync: (event) => resyncs.push(event) };
  return { resyncs, instrumentation };
}

function textSink() {
  const sink = {
    text: '',
    reset(data: { text: string }) {
      sink.text = data.text;
    },
    append(chunk: string) {
      sink.text += chunk;
    },
  };
  return sink;
}

/** Like ProjectAttachmentManager.track(): the first subscriber starts work that publishes. */
function startsOnSubscribe() {
  const state = cell<ProjectState>({ kind: 'absent' });
  const provider = expose(api.project, {
    state: () => {
      queueMicrotask(() => state.set({ kind: 'attaching' }));
      return state;
    },
  });
  return { state, provider };
}

/** A worker wire serving `upstream`, and a main wire forwarding it through `asLiveSource()`. */
function twoHops(upstream: {
  project?: LiveModelProvider<typeof api.project> | LeasedLiveModelProvider<typeof api.project>;
  output?: () => LiveSource;
}) {
  const worker = createTestWire(api, {
    project: upstream.project ?? noProject,
    output: upstream.output ?? (() => new LiveLogSource()),
    build: noJob,
  } as never);
  const main = createTestWire(api, {
    project: {
      kind: 'liveModelProvider',
      contract: api.project,
      resolveState: (key: { id: string }) =>
        worker.client.project.state(key, 'state').asLiveSource(),
      runMutation: async () => {
        throw new Error('no mutations');
      },
    },
    output: (key: { id: string }) => worker.client.output.handle(key).asLiveSource(),
    build: noJob,
  } as never);
  return { worker, main };
}

describe('opening a live state without a resync', () => {
  it('holds an update published between subscribe and the snapshot, which covers it', async () => {
    let value: ProjectState = { kind: 'absent' };
    let sequence = 0;
    const subscribers = new Set<(update: LiveUpdate) => void>();
    const snapshotGate = deferred<void>();
    const source: LiveSource = {
      async snapshot(): Promise<LiveSnapshot<unknown>> {
        await snapshotGate.promise;
        return { generation: 1, sequence, timestamp: 0, data: structuredClone(value) };
      },
      subscribe(cb) {
        subscribers.add(cb);
        return () => subscribers.delete(cb);
      },
    };
    const publish = (next: ProjectState) => {
      value = next;
      const baseSequence = sequence++;
      const delta = [{ op: 'replace', path: [], value: next }];
      for (const cb of subscribers) {
        cb({ generation: 1, baseSequence, sequence, timestamp: 0, delta });
      }
    };
    const wire = createTestWire(api, {
      project: { ...noProject, resolveState: () => source },
      output: () => new LiveLogSource(),
      build: noJob,
    } as never);
    const { resyncs, instrumentation } = recordResyncs();
    const cache = createLiveModelReplicaCache(api.project, wire.client.project, {
      instrumentation,
    });
    const lease = cache.acquire({ id: 'p' });
    await turns(20);
    expect(subscribers.size).toBe(1);
    publish({ kind: 'attaching' }); // reaches the client before the snapshot result
    await turns(20);
    snapshotGate.resolve(); // the snapshot already contains it
    const instance = await lease.ready();
    expect(instance.states.state.current()).toEqual({ kind: 'attaching' });
    publish({ kind: 'ready' });
    await turns(20);
    expect(instance.states.state.current()).toEqual({ kind: 'ready' });
    expect(resyncs).toEqual([]);
    await lease.release();
    await cache.dispose();
    await wire.dispose();
  });

  it('opens a state that publishes on first subscribe, directly and through a passthrough', async () => {
    for (const hops of [1, 2] as const) {
      const { state, provider } = startsOnSubscribe();
      const direct =
        hops === 1
          ? createTestWire(api, {
              project: provider,
              output: () => new LiveLogSource(),
              build: noJob,
            })
          : undefined;
      const forwarded = hops === 2 ? twoHops({ project: provider }) : undefined;
      const client = direct?.client ?? forwarded!.main.client;
      const { resyncs, instrumentation } = recordResyncs();
      const cache = createLiveModelReplicaCache(api.project, client.project, { instrumentation });
      const lease = cache.acquire({ id: 'p' });
      const instance = await lease.ready();
      await turns(40);
      state.set({ kind: 'ready' });
      await turns(40);
      expect(instance.states.state.current(), `${hops} hop(s)`).toEqual({ kind: 'ready' });
      expect(resyncs, `${hops} hop(s)`).toEqual([]);
      await lease.release();
      await cache.dispose();
      await direct?.dispose();
      await forwarded?.main.dispose();
      await forwarded?.worker.dispose();
    }
  });

  it('a publish at any point of a two-hop open is neither lost nor resynced', async () => {
    for (let delay = 0; delay <= 40; delay += 1) {
      const state = cell<ProjectState>({ kind: 'absent' });
      const provider = expose(api.project, { state: () => state });
      const { worker, main } = twoHops({ project: provider });
      const { resyncs, instrumentation } = recordResyncs();
      const cache = createLiveModelReplicaCache(api.project, main.client.project, {
        instrumentation,
      });
      const lease = cache.acquire({ id: 'p' });
      void turns(delay).then(() => state.set({ kind: 'attaching' }));
      const instance = await lease.ready();
      await turns(60);
      state.set({ kind: 'ready' });
      await turns(60);
      expect(instance.states.state.current(), `publish after ${delay} turns`).toEqual({
        kind: 'ready',
      });
      expect(resyncs, `publish after ${delay} turns`).toEqual([]);
      await lease.release();
      await cache.dispose();
      await main.dispose();
      await worker.dispose();
    }
  });
});

describe('opening a live log without a resync', () => {
  // Over in-process links the output never lands between a hop serving the snapshot and
  // subscribing (the known limit of #3498, which resyncs when it happens); every other timing
  // must not resync.
  it('a two-hop terminal open does not resync for output at any of 41 timings', async () => {
    for (let delay = 0; delay <= 40; delay += 1) {
      const log = new LiveLogSource({ generation: 2000 });
      const { worker, main } = twoHops({ output: () => log });
      const { resyncs, instrumentation } = recordResyncs();
      const sink = textSink();
      const cache = createLiveLogReplicaCache(api.output, main.client.output, {
        instrumentation,
        store: () => sink,
      });
      const lease = cache.acquire({ id: 't' });
      void turns(delay).then(() => log.append('prompt$ '));
      await lease.ready();
      await turns(60);
      log.append('ls\r\n');
      await turns(60);
      expect(sink.text, `output after ${delay} turns`).toBe('prompt$ ls\r\n');
      expect(resyncs, `output after ${delay} turns`).toEqual([]);
      await lease.release();
      await cache.dispose();
      await main.dispose();
      await worker.dispose();
    }
  });
});

describe('opening a live job without a resync', () => {
  it('keeps progress reported at any point of the open', async () => {
    for (let delay = 0; delay <= 40; delay += 1) {
      const gate = deferred<void>();
      const wire = createTestWire(api, {
        project: noProject,
        output: () => new LiveLogSource(),
        build: {
          run: async (_input: unknown, ctx: LiveJobContext<{ step: number }>) => {
            await turns(delay);
            ctx.progress({ step: 1 });
            await gate.promise;
            ctx.progress({ step: 2 });
            return ok({ steps: 2 });
          },
          toError: () => ({ message: 'failed' }),
        },
      } as never);
      const { resyncs, instrumentation } = recordResyncs();
      const jobs = createLiveJobReplicaCache(api.build, wire.client.build, { instrumentation });
      const lease = await jobs.start({});
      const job = await lease.ready();
      const progress: number[] = [];
      job.onProgress((entry) => progress.push(entry.step));
      await turns(60);
      gate.resolve();
      await expect(job.result, `progress after ${delay} turns`).resolves.toEqual({ steps: 2 });
      expect(job.getState(), `progress after ${delay} turns`).toMatchObject({
        status: 'succeeded',
        progress: [{ step: 1 }, { step: 2 }],
      });
      expect(resyncs, `progress after ${delay} turns`).toEqual([]);
      await lease.release();
      await jobs.dispose();
      await wire.dispose();
    }
  });
});

describe('a replica applies updates its first seed replays', () => {
  it('ReplicaJob mirrors an update that arrived before the snapshot result', async () => {
    let push: ((update: LiveUpdate) => void) | undefined;
    const snapshotGate = deferred<void>();
    const running = { status: 'running', startedAt: 1, progress: [], progressCount: 0 };
    const handle = {
      topic: 'job',
      snapshot: async () => {
        await snapshotGate.promise;
        return { generation: 1, sequence: 0, timestamp: 0, data: running };
      },
      attach: async (cb: (update: LiveUpdate) => void) => {
        push = cb;
        return () => {};
      },
    };
    const job = new ReplicaJob({ def: api.build, handle: () => handle } as never, 'job-1');
    await turns(5);
    // A peer that delivers an update ahead of the snapshot result: held, then replayed.
    push!({
      generation: 1,
      baseSequence: 0,
      sequence: 1,
      timestamp: 0,
      delta: [
        { op: 'replace', path: ['progress'], value: [{ step: 1 }] },
        { op: 'replace', path: ['progressCount'], value: 1 },
      ],
    });
    snapshotGate.resolve();
    await job.ready;
    expect(job.getState()).toMatchObject({ status: 'running', progress: [{ step: 1 }] });
    expect((await job.snapshot()).data).toMatchObject({ progress: [{ step: 1 }] });
    await job.dispose();
  });
});
