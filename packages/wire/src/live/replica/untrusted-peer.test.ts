import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LiveSnapshot, LiveSource, LiveUpdate } from '../../api/channel';
import { connect } from '../../api/connect';
import { defineContract, liveModel, liveState } from '../../api/define';
import type { WireResyncEvent } from '../../api/instrumentation';
import { serve } from '../../api/serve';
import { streamTransport } from '../../api/transports/stream';
import { client } from '../../rpc/client';
import { createController } from '../../rpc/controller';
import { expose } from '../../state/bridge/expose';
import { cell } from '../../state/core';
import { createReactiveMobxStore } from '../mobx/mobx-store';
import type { LiveModelProvider } from './provider';
import { createLiveModelReplicaCache } from './replica';
import type { StateStore } from './store';

type Tasks = { tasks: Record<string, Record<string, unknown>> };

const contract = defineContract({
  board: liveModel({
    key: z.object({ id: z.string() }),
    states: {
      state: liveState({
        data: z.object({ tasks: z.record(z.string(), z.looseObject({})) }),
      }),
    },
  }),
});

const proto = Object.prototype as Record<string, unknown>;

afterEach(() => {
  delete proto.polluted;
});

/**
 * A stand-in for a remote workspace server the desktop must not trust: it serves whatever
 * snapshots and updates the test scripts, over the same JSON stream framing the desktop uses
 * for SSH-connected hosts, so `__proto__` keys arrive as own properties.
 */
function hostileHost() {
  const snapshots: LiveSnapshot<Tasks>[] = [];
  const subscribers = new Set<(update: LiveUpdate) => void>();
  let snapshotCalls = 0;
  const source: LiveSource = {
    snapshot() {
      const next = snapshots[Math.min(snapshotCalls, snapshots.length - 1)];
      snapshotCalls += 1;
      return structuredClone(next) as LiveSnapshot<unknown>;
    },
    subscribe(cb) {
      subscribers.add(cb);
      return () => subscribers.delete(cb);
    },
  };
  const provider: LiveModelProvider<typeof contract.board> = {
    kind: 'liveModelProvider',
    contract: contract.board,
    resolveState: () => source,
    runMutation: async () => {
      throw new Error('no mutations');
    },
  };

  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const stop = serve(
    streamTransport(toServer, toClient),
    createController(contract, { board: provider })
  );
  const remote = client(contract, connect(streamTransport(toClient, toServer)));

  return {
    remote,
    snapshots,
    get snapshotCalls() {
      return snapshotCalls;
    },
    send(update: Omit<LiveUpdate, 'timestamp'>) {
      for (const cb of subscribers) cb({ ...update, timestamp: 0 });
    },
    stop,
  };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('condition not reached');
}

const stores: Array<[string, (() => StateStore<unknown>) | undefined]> = [
  ['plain store', undefined],
  ['reactive MobX store', () => createReactiveMobxStore()],
];

describe.each(stores)('replica over an untrusted peer (%s)', (_name, store) => {
  async function attach() {
    const host = hostileHost();
    host.snapshots.push({
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: { tasks: { t1: { id: 't1' } } },
    });
    const resyncs: WireResyncEvent[] = [];
    const replica = createLiveModelReplicaCache(contract.board, host.remote.board, {
      stores: store ? { state: store as () => StateStore<Tasks> } : undefined,
      instrumentation: { resync: (event) => resyncs.push(event) },
    });
    const lease = replica.acquire({ id: 'b' });
    const instance = await lease.ready();
    const state = instance.states.state;
    return {
      host,
      resyncs,
      state,
      async close() {
        await lease.release();
        await replica.dispose();
        host.stop();
      },
    };
  }

  // Raw JSON, as the stream transport delivers it: `JSON.parse` makes `__proto__` an own key.
  const crafted: Array<[string, string]> = [
    ['a __proto__ path', '[{"op":"add","path":["__proto__","polluted"],"value":"yes"}]'],
    [
      'a constructor.prototype path',
      '[{"op":"add","path":["constructor","prototype","polluted"],"value":"yes"}]',
    ],
    [
      'a nested __proto__ path',
      '[{"op":"replace","path":["tasks","t1","__proto__","polluted"],"value":"yes"}]',
    ],
    [
      'a value with an own __proto__ key',
      '[{"op":"add","path":["tasks","t2"],"value":{"id":"t2","__proto__":{"polluted":"yes"}}}]',
    ],
  ];

  it.each(crafted)('refuses %s, resyncs, and keeps following the peer', async (_label, delta) => {
    const { host, resyncs, state, close } = await attach();
    try {
      // A legitimate update first, so the refused one is not the first after seed.
      host.send({
        generation: 1,
        baseSequence: 0,
        sequence: 1,
        delta: [{ op: 'replace', path: ['tasks', 't1', 'title'], value: 'one' }],
      });
      await until(() => state.cursor?.sequence === 1);

      // The authoritative snapshot the replica refetches after refusing the patch.
      host.snapshots.push({
        generation: 1,
        sequence: 2,
        timestamp: 0,
        data: { tasks: { t1: { id: 't1', title: 'two' } } },
      });
      host.send({
        generation: 1,
        baseSequence: 1,
        sequence: 2,
        delta: JSON.parse(delta),
      });
      await until(() => resyncs.length > 0 && state.cursor?.sequence === 2);

      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(resyncs[0]).toMatchObject({ reason: 'patch-failed' });
      expect(String(resyncs[0]?.details?.error)).toMatch(/UnsafePatchError/);
      const current = state.current() as Tasks;
      expect(JSON.parse(JSON.stringify(current))).toEqual({
        tasks: { t1: { id: 't1', title: 'two' } },
      });
      for (const task of Object.values(current.tasks)) {
        expect(Object.getPrototypeOf(task)).toBe(Object.prototype);
        expect((task as Record<string, unknown>).polluted).toBeUndefined();
      }

      // The session is intact: the next ordinary update applies normally.
      host.send({
        generation: 1,
        baseSequence: 2,
        sequence: 3,
        delta: [{ op: 'add', path: ['tasks', 't3'], value: { id: 't3' } }],
      });
      await until(() => state.cursor?.sequence === 3);
      expect(Object.keys((state.current() as Tasks).tasks)).toEqual(['t1', 't3']);
      expect(resyncs).toHaveLength(1);
    } finally {
      await close();
    }
  });

  it('applies keys that only look unusual without a resync', async () => {
    const { host, resyncs, state, close } = await attach();
    try {
      host.send({
        generation: 1,
        baseSequence: 0,
        sequence: 1,
        delta: [
          { op: 'add', path: ['tasks', 'constructor'], value: { id: 'constructor' } },
          { op: 'add', path: ['tasks', 'prototype'], value: { id: 'prototype' } },
          { op: 'add', path: ['tasks', 'prototype', 'toString'], value: 'x' },
          { op: 'add', path: ['tasks', 'hasOwnProperty'], value: { id: 'hasOwnProperty' } },
          { op: 'replace', path: ['tasks', 't1', 'constructor'], value: 'own' },
        ],
      });
      await until(() => state.cursor?.sequence === 1);
      expect(resyncs).toEqual([]);
      expect(JSON.parse(JSON.stringify(state.current()))).toEqual({
        tasks: {
          t1: { id: 't1', constructor: 'own' },
          constructor: { id: 'constructor' },
          prototype: { id: 'prototype', toString: 'x' },
          hasOwnProperty: { id: 'hasOwnProperty' },
        },
      });
    } finally {
      await close();
    }
  });
});

describe('diff publisher whose state holds an own __proto__ key', () => {
  it('keeps the replica in step with the source without polluting either side', async () => {
    const state = cell<Tasks>({ tasks: { t1: { id: 't1', env: { A: '1' } } } });
    const provider = expose(contract.board, { state: () => state }, { publish: 'diff' });
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const stop = serve(
      streamTransport(toServer, toClient),
      createController(contract, { board: provider })
    );
    const remote = client(contract, connect(streamTransport(toClient, toServer)));
    const resyncs: WireResyncEvent[] = [];
    const replica = createLiveModelReplicaCache(contract.board, remote.board, {
      instrumentation: { resync: (event) => resyncs.push(event) },
    });
    const lease = replica.acquire({ id: 'b' });
    const instance = await lease.ready();
    try {
      // A legitimate (if odd) env var named `__proto__`, as `JSON.parse` reads it from a file.
      const next = JSON.parse(
        '{"tasks":{"t1":{"id":"t1","env":{"A":"2","__proto__":{"polluted":"yes"}}}}}'
      ) as Tasks;
      state.set(next);
      await until(() => resyncs.length > 0 && instance.states.state.cursor?.sequence === 1);

      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      const replicated = instance.states.state.current() as Tasks;
      expect(replicated).toStrictEqual(next);
      expect(Object.getPrototypeOf(replicated.tasks.t1?.env)).toBe(Object.prototype);

      state.set({ tasks: { t1: { id: 't1', env: { A: '3' } } } });
      await until(() => instance.states.state.cursor?.sequence === 2);
      expect(instance.states.state.current()).toStrictEqual({
        tasks: { t1: { id: 't1', env: { A: '3' } } },
      });
      expect(resyncs).toHaveLength(1);
    } finally {
      await lease.release();
      await replica.dispose();
      await provider.dispose();
      stop();
    }
  });
});
