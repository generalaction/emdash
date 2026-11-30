import { describe, expect, it } from 'vitest';
import type { LiveSnapshot, LiveUpdate } from '../api/channel';
import type { WireResyncEvent } from '../api/instrumentation';
import { resyncMarkStale, resyncRetry } from './follower';
import { LiveStateClient, LiveStateSource } from './state';

// #3498: updates that arrive before the owner's first seed are held and replayed by that seed,
// not answered with a resync.

type State = { log: number[] };

async function turns(count = 20): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

function setup() {
  const source = new LiveStateSource<State>({ log: [] }, 7);
  const updates: LiveUpdate[] = [];
  source.subscribe((update) => updates.push(update));
  const resyncs: WireResyncEvent[] = [];
  let refetches = 0;
  const changes: number[][] = [];
  const client = new LiveStateClient<State>(
    undefined,
    async () => {
      refetches += 1;
      return source.snapshot();
    },
    (value) => changes.push([...value.log]),
    { onResyncFailed: resyncRetry(), instrumentation: { resync: (event) => resyncs.push(event) } }
  );
  const push = (value: number) =>
    source.produce((draft) => {
      draft.log.push(value);
    });
  return { source, updates, resyncs, client, push, changes, refetches: () => refetches };
}

describe('LiveFollower before the first seed', () => {
  it('skips held updates the seed covers and applies the newer ones in order', () => {
    const { source, updates, resyncs, client, push } = setup();
    push(1);
    const snapshot: LiveSnapshot<State> = source.snapshot(); // covers 1
    push(2);
    for (const update of updates) client.applyUpdate(update); // 1 and 2 arrive first
    client.seed(snapshot);
    expect(client.getSnapshot()).toEqual({ log: [1, 2] });
    expect(client.cursor).toEqual({ generation: 7, sequence: 2 });
    expect(resyncs).toEqual([]);
    expect(client.stale).toBe(false);
  });

  it('still resyncs on a real gap among the held updates', async () => {
    const { source, updates, resyncs, client, push, refetches } = setup();
    const snapshot = source.snapshot(); // sequence 0
    push(1);
    push(2);
    client.applyUpdate(updates[1]!); // 1 was lost
    client.seed(snapshot);
    expect(resyncs.map((event) => event.reason)).toEqual(['sequence-gap']);
    await turns();
    expect(refetches()).toBe(1);
    expect(client.getSnapshot()).toEqual({ log: [1, 2] });
    expect(client.stale).toBe(false);
  });

  it('an owner that never seeds still ends fresh: a full hold buffer resyncs', async () => {
    const { updates, resyncs, client, push } = setup();
    for (let i = 1; i <= 1_001; i += 1) push(i);
    for (const update of updates) client.applyUpdate(update);
    expect(resyncs).toHaveLength(1);
    expect(resyncs[0]).toMatchObject({
      reason: 'sequence-gap',
      details: { reason: 'update-before-seed' },
    });
    await turns();
    expect(client.isReady()).toBe(true);
    expect(client.getSnapshot()?.log).toHaveLength(1_001);
  });

  it('a callback that throws during the replay does not wedge the follower', async () => {
    const source = new LiveStateSource<State>({ log: [] }, 7);
    const updates: LiveUpdate[] = [];
    source.subscribe((update) => updates.push(update));
    let throwOnce = true;
    const client = new LiveStateClient<State>(
      undefined,
      async () => source.snapshot(),
      (_value, meta) => {
        if (meta.kind === 'update' && throwOnce) {
          throwOnce = false;
          throw new Error('listener failed');
        }
      },
      { onResyncFailed: resyncRetry() }
    );
    const snapshot = source.snapshot();
    source.produce((draft) => {
      draft.log.push(1);
    });
    source.produce((draft) => {
      draft.log.push(2);
    });
    client.applyUpdate(updates[0]!);
    client.applyUpdate(updates[1]!);
    expect(() => client.seed(snapshot)).toThrow('listener failed');
    // A later update and a refresh both complete, and the follower ends current.
    source.produce((draft) => {
      draft.log.push(3);
    });
    client.applyUpdate(updates[2]!);
    await expect(client.refresh()).resolves.toBeUndefined();
    expect(client.getSnapshot()).toEqual({ log: [1, 2, 3] });
    expect(client.stale).toBe(false);
  });

  it('an update delivered from a seed callback is applied after the held ones', () => {
    const source = new LiveStateSource<State>({ log: [] }, 7);
    const updates: LiveUpdate[] = [];
    source.subscribe((update) => updates.push(update));
    const resyncs: WireResyncEvent[] = [];
    const applied: number[] = [];
    let deliverFromSeed: (() => void) | undefined;
    const client: LiveStateClient<State> = new LiveStateClient<State>(
      undefined,
      async () => source.snapshot(),
      (value, meta) => {
        if (meta.kind === 'seed') deliverFromSeed?.();
        else applied.push(value.log.at(-1)!);
      },
      { onResyncFailed: resyncRetry(), instrumentation: { resync: (event) => resyncs.push(event) } }
    );
    const snapshot = source.snapshot(); // sequence 0
    source.produce((draft) => {
      draft.log.push(1);
    });
    client.applyUpdate(updates[0]!); // u1 held
    source.produce((draft) => {
      draft.log.push(2);
    });
    deliverFromSeed = () => {
      deliverFromSeed = undefined;
      client.applyUpdate(updates[1]!); // u2, synchronously from the seed's change callback
    };
    client.seed(snapshot);
    expect(applied).toEqual([1, 2]);
    expect(client.getSnapshot()).toEqual({ log: [1, 2] });
    expect(resyncs).toEqual([]);
  });

  it('after a resync gave up before any seed, the next update starts a new resync', async () => {
    const source = new LiveStateSource<State>({ log: [] }, 7);
    const updates: LiveUpdate[] = [];
    source.subscribe((update) => updates.push(update));
    let fail = true;
    let refetches = 0;
    const client = new LiveStateClient<State>(
      undefined,
      async () => {
        refetches += 1;
        if (fail) throw new Error('offline');
        return source.snapshot();
      },
      () => {},
      { onResyncFailed: resyncMarkStale() }
    );
    await expect(client.refresh()).rejects.toThrow('offline');
    expect(refetches).toBe(1);
    fail = false;
    source.produce((draft) => {
      draft.log.push(1);
    });
    client.applyUpdate(updates[0]!);
    await turns();
    expect(refetches).toBe(2);
    expect(client.getSnapshot()).toEqual({ log: [1] });
  });

  it('a refresh requested during the replay resolves, and a re-entrant update keeps its order', async () => {
    const source = new LiveStateSource<State>({ log: [] }, 7);
    const updates: LiveUpdate[] = [];
    source.subscribe((update) => updates.push(update));
    let refreshed: Promise<void> | undefined;
    const order: number[] = [];
    let reentered = false;
    const client: LiveStateClient<State> = new LiveStateClient<State>(
      undefined,
      async () => source.snapshot(),
      (value, meta) => {
        if (meta.kind !== 'update') return;
        order.push(value.log.at(-1)!);
        if (!reentered) {
          reentered = true;
          refreshed = client.refresh();
          // Delivered from inside a change callback while the replay is still running.
          source.produce((draft) => {
            draft.log.push(3);
          });
          client.applyUpdate(updates.at(-1)!);
        }
      },
      { onResyncFailed: resyncRetry() }
    );
    const snapshot = source.snapshot();
    source.produce((draft) => {
      draft.log.push(1);
    });
    source.produce((draft) => {
      draft.log.push(2);
    });
    client.applyUpdate(updates[0]!);
    client.applyUpdate(updates[1]!);
    client.seed(snapshot);
    expect(order).toEqual([1, 2, 3]);
    await expect(refreshed).resolves.toBeUndefined();
    expect(client.getSnapshot()).toEqual({ log: [1, 2, 3] });
  });
});
