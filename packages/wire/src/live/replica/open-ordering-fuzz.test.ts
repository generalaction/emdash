import type { Unsubscribe } from '@emdash/shared';
import { describe, expect, it } from 'vitest';
import type { LiveSource, LiveUpdate } from '../../api/channel';
import { connect, type Connection } from '../../api/connect';
import type { Controller } from '../../api/controller';
import type { WireInstrumentation } from '../../api/instrumentation';
import type { WireMessage, WireTransport } from '../../api/protocol';
import { serve } from '../../api/serve';
import { LiveLogSource } from '../log/source';
import { LiveStateSource } from '../state/source';
import { ReplicaLog } from './log';
import { ReplicaState } from './state';

// #3498: seeded interleavings of open (attach + snapshot), publish, delivery, close and reopen,
// directly and through a passthrough hop whose upstream link is stepped too, with faults
// injected on some topics. Invariants:
// (i) no viewer resyncs unless a frame was lost or reordered on its way to it (checked at each
//     resync against the updates that viewer actually received), or its source reseeded. A log
//     chunk published between a hop serving the snapshot and subscribing is a lost frame: that
//     window is the known limit of #3498, and it heals through this resync;
// (ii) a viewer that saw an injected drop, reorder or reseed resyncs at least once;
// (iii) at quiescence every viewer equals its source, including viewers whose own first snapshot
//      request failed (another injected fault): the resync that heals them is justified.
// No clock is involved: delivery is stepped by the test, and only microtasks run in between.

type Kind = 'state' | 'log';
type StateValue = { n: number; items: number[] };

function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

async function turns(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

/** A transport pair whose frames move only when the test delivers them. */
function steppedPair() {
  const queues = { toServer: [] as WireMessage[], toClient: [] as WireMessage[] };
  const listeners = {
    server: new Set<(message: WireMessage) => void>(),
    client: new Set<(message: WireMessage) => void>(),
  };
  const endpoint = (
    outgoing: WireMessage[],
    incoming: Set<(message: WireMessage) => void>
  ): WireTransport => ({
    post(message) {
      outgoing.push(structuredClone(message));
    },
    onMessage(cb): Unsubscribe {
      incoming.add(cb);
      return () => incoming.delete(cb);
    },
    onDisconnect: () => () => {},
  });
  const deliver = (direction: 'toServer' | 'toClient') => {
    const message = queues[direction].shift();
    if (!message) return false;
    const targets = direction === 'toServer' ? listeners.server : listeners.client;
    stats.delivered += 1;
    for (const cb of [...targets]) cb(message);
    return true;
  };
  return {
    queues,
    server: endpoint(queues.toClient, listeners.server),
    client: endpoint(queues.toServer, listeners.client),
    deliver,
  };
}

function controllerFor(sources: Map<string, LiveSource>): Controller {
  return {
    call: async () => undefined,
    resolveLive: (topic) => sources.get(topic) ?? null,
    acquireLive: (topic) => {
      const source = sources.get(topic);
      return source ? { ready: async () => source, release: async () => {} } : null;
    },
  };
}

function passthrough(connection: Connection, topic: string): LiveSource {
  return {
    snapshot: () => connection.snapshot(topic),
    subscribe: (cb, options) =>
      connection.attach(topic, cb, {
        onReattach: options?.onGap,
        onReattachError: options?.onError,
        signal: options?.signal,
      }),
  };
}

type Viewer = {
  kind: Kind;
  topic: string;
  /** Every update that reached this viewer's handle, in arrival order. */
  received: LiveUpdate[];
  replica: ReplicaState<StateValue> | ReplicaLog;
  resyncs: number;
  /** A fault reached this viewer while it was open: (ii) applies, not (i). */
  faulted: boolean;
  closed: boolean;
  /** Its own first snapshot request failed (injected): it is never seeded by its owner. */
  firstSnapshotFailed: boolean;
};

type Fault = 'drop' | 'reorder' | 'reseed';

const stats = {
  viewers: 0,
  closes: 0,
  faults: 0,
  faultResyncs: 0,
  passthroughSeeds: 0,
  delivered: 0,
  /** Resyncs from a frame lost without an injected fault: the attach window was explored. */
  windowLosses: 0,
  /** Viewers whose first snapshot request failed, and those of them that ended equal to the source. */
  firstSnapshotFailures: 0,
  convergedAfterFailedSnapshot: 0,
};

async function runSeed(seed: number): Promise<string[]> {
  const rng = makeRng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;
  const failures: string[] = [];
  const topics = { state: 'state:0', log: 'log:0' } as const;
  const state = new LiveStateSource<StateValue>({ n: 0, items: [] }, 1_000);
  const log = new LiveLogSource({ generation: 1_000 });
  let counter = 0;
  const publish = (kind: Kind) => {
    counter += 1;
    if (kind === 'state') {
      const value = counter;
      state.produce((draft) => {
        draft.n = value;
        draft.items.push(value);
        if (draft.items.length > 6) draft.items.shift();
      });
    } else {
      log.append(`c${counter};`);
    }
  };

  // Both links are stepped: with a passthrough hop, main forwards to a worker as the desktop
  // main process does, and the worker link moves only when the test delivers on it.
  const viaPassthrough = rng() < 0.5;
  const reseeded = { state: false, log: false };
  if (viaPassthrough) stats.passthroughSeeds += 1;
  const workerSources = new Map<string, LiveSource>([
    [topics.state, state],
    [topics.log, log],
  ]);
  const disposers: Array<() => void> = [];
  let mainSources = workerSources;
  const upstream = viaPassthrough ? steppedPair() : undefined;
  if (upstream) {
    disposers.push(serve(upstream.server, controllerFor(workerSources)));
    const upstreamConnection = connect(upstream.client, { callTimeoutMs: 0 });
    disposers.push(() => upstreamConnection.dispose());
    mainSources = new Map([
      [topics.state, passthrough(upstreamConnection, topics.state)],
      [topics.log, passthrough(upstreamConnection, topics.log)],
    ]);
  }
  const link = steppedPair();
  disposers.push(serve(link.server, controllerFor(mainSources)));
  const connection = connect(link.client, { callTimeoutMs: 0 });
  disposers.push(() => connection.dispose());

  const viewers: Viewer[] = [];
  const open = (kind: Kind) => {
    const topic = topics[kind];
    const viewer: Viewer = {
      kind,
      topic,
      received: [],
      replica: undefined as never,
      resyncs: 0,
      faulted: false,
      firstSnapshotFailed: rng() < 0.1,
      closed: false,
    };
    let snapshotsRequested = 0;
    const instrumentation: WireInstrumentation = {
      resync: (event) => {
        viewer.resyncs += 1;
        const why = justification(viewer, event.reason, event.details ?? {});
        if (why === undefined) {
          failures.push(
            `seed ${seed} ${kind} viewer${viaPassthrough ? ' (passthrough)' : ''}: resync ` +
              `${event.reason} ${JSON.stringify(event.details)} without a lost or reordered frame`
          );
        } else if (why === 'lost' && !viewer.faulted) {
          stats.windowLosses += 1;
        }
      },
    };
    const handle = {
      topic,
      snapshot: () => {
        const request = connection.snapshot(topic);
        if (!viewer.firstSnapshotFailed || snapshotsRequested++ > 0) return request;
        // Sent, but its answer is lost, as after a timeout.
        return request.then(() => Promise.reject(new Error('first snapshot failed')));
      },
      attach: (push: (update: LiveUpdate) => void, options: never) =>
        connection.attach(
          topic,
          (update) => {
            viewer.received.push({ ...update, delta: undefined });
            push(update);
          },
          options
        ),
    };
    viewer.replica =
      kind === 'state'
        ? new ReplicaState<StateValue>(handle as never, { instrumentation })
        : new ReplicaLog(handle as never, { instrumentation });
    void viewer.replica.ready.catch(() => {});
    viewers.push(viewer);
    stats.viewers += 1;
  };
  const live = (kind?: Kind) =>
    viewers.filter((viewer) => !viewer.closed && (kind === undefined || viewer.kind === kind));

  /** Why a resync is allowed: a frame lost or reordered on the way, or a source reseed. */
  const justification = (
    viewer: Viewer,
    reason: string,
    details: Record<string, unknown>
  ): 'lost' | 'reseed' | 'snapshot-failed' | undefined => {
    if (reason === 'generation') return reseeded[viewer.kind] ? 'reseed' : undefined;
    // Never seeded by its owner: the first update resyncs it, as intended.
    if (viewer.firstSnapshotFailed && details['reason'] === 'update-before-seed') {
      return 'snapshot-failed';
    }
    if (reason !== 'sequence-gap' || typeof details['expected'] !== 'number') return undefined;
    // The update that left the gap, and the one the follower expected in its generation.
    const trigger = [...viewer.received]
      .reverse()
      .find((update) => update.baseSequence === details['got']);
    if (!trigger) return undefined;
    const arrived = viewer.received.some(
      (update) =>
        update.generation === trigger.generation && update.baseSequence === details['expected']
    );
    return arrived ? undefined : 'lost';
  };

  /** Delivers everything on every link until nothing moves any more. */
  const quiesce = async () => {
    for (let idle = 0, round = 0; idle < 3 && round < 500; round += 1) {
      let moved = false;
      for (const pair of upstream ? [upstream, link] : [link]) {
        while (pair.deliver('toServer')) moved = true;
        while (pair.deliver('toClient')) moved = true;
      }
      await turns(30);
      idle = moved ? 0 : idle + 1;
    }
  };

  const inject = async (fault: Fault) => {
    const kind = pick<Kind>(['state', 'log']);
    await quiesce();
    const targets = live(kind);
    if (targets.length === 0) return;
    stats.faults += 1;
    for (const viewer of targets) viewer.faulted = true;
    if (fault === 'reseed') {
      reseeded[kind] = true;
      if (kind === 'state') state.reseed({ n: -1, items: [] });
      else log.reseed();
      publish(kind);
      return;
    }
    publish(kind);
    publish(kind);
    // Both updates travel (and, with the passthrough, arrive at main) before the fault.
    for (let i = 0; i < 20; i += 1) {
      while (upstream?.deliver('toClient'));
      await turns(10);
    }
    const frames = link.queues.toClient;
    const indexes = frames.flatMap((message, index) =>
      message.kind === 'update' && message.topic === topics[kind] ? [index] : []
    );
    if (fault === 'drop') {
      // Drop the first of the two: the second then leaves a gap for every target.
      const first = indexes.length - 2;
      if (first < 0) throw new Error('fault frames did not reach the link');
      frames.splice(indexes[first]!, 1);
      return;
    }
    const [a, b] = indexes.slice(-2);
    if (a === undefined || b === undefined) throw new Error('fault frames did not reach the link');
    [frames[a], frames[b]] = [frames[b]!, frames[a]!];
  };

  const faultSeed = rng() < 0.3;
  open('state');
  open('log');
  for (let step = 0; step < 80; step += 1) {
    const roll = rng();
    const hop = upstream && rng() < 0.5 ? upstream : link;
    if (roll < 0.3) publish(pick<Kind>(['state', 'log']));
    else if (roll < 0.5) hop.deliver('toServer');
    else if (roll < 0.7) hop.deliver('toClient');
    else if (roll < 0.76) {
      while (hop.deliver('toClient'));
    } else if (roll < 0.84) {
      const kind = pick<Kind>(['state', 'log']);
      if (live(kind).length < 2) open(kind);
    } else if (roll < 0.9) {
      const candidates = live();
      if (candidates.length > 0) {
        const viewer = pick(candidates);
        viewer.closed = true;
        stats.closes += 1;
        void viewer.replica.dispose();
      }
    } else if (roll < 0.94 && faultSeed) {
      await inject(pick<Fault>(['drop', 'reorder', 'reseed']));
    }
    await turns(1 + Math.floor(rng() * 12));
  }
  publish('state');
  publish('log');
  await quiesce();
  // Every hop is subscribed now. A chunk lost in the attach window is noticed only on the next
  // one (the known limit), so publish once more before comparing viewers with their sources.
  publish('state');
  publish('log');
  await quiesce();

  for (const viewer of live()) {
    const name = `seed ${seed} ${viewer.kind} viewer${viaPassthrough ? ' (passthrough)' : ''}`;
    if (viewer.faulted && viewer.resyncs > 0) stats.faultResyncs += 1;
    if (viewer.firstSnapshotFailed) stats.firstSnapshotFailures += 1;
    if (viewer.faulted && viewer.resyncs === 0) {
      failures.push(`${name}: a fault reached it but it never resynced`);
    }
    let current: string;
    try {
      current =
        viewer.kind === 'state'
          ? JSON.stringify((viewer.replica as ReplicaState<StateValue>).current())
          : (viewer.replica as ReplicaLog).text();
    } catch {
      current = '<never seeded>';
    }
    const source =
      viewer.kind === 'state' ? JSON.stringify(state.snapshot().data) : log.snapshot().data.text;
    if (current !== source) {
      failures.push(
        `${name}${viewer.firstSnapshotFailed ? ' (first snapshot failed)' : ''}: ${current} != source`
      );
    } else if (viewer.firstSnapshotFailed) {
      stats.convergedAfterFailedSnapshot += 1;
    }
  }
  for (const viewer of live()) await viewer.replica.dispose();
  for (const dispose of disposers.reverse()) dispose();
  return failures;
}

describe('seeded open/attach/snapshot/update/detach interleavings (#3498)', () => {
  it('resyncs only when a frame was lost or reordered or the source reseeded', async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 3_000 && failures.length < 10; seed += 1) {
      failures.push(...(await runSeed(seed)));
    }
    expect(failures).toEqual([]);
    // The interleavings must actually exercise what they claim to.
    expect(stats.viewers).toBeGreaterThan(15_000);
    expect(stats.closes).toBeGreaterThan(10_000);
    expect(stats.passthroughSeeds).toBeGreaterThan(1_200);
    expect(stats.faults).toBeGreaterThan(1_500);
    expect(stats.faultResyncs).toBeGreaterThan(600);
    expect(stats.delivered).toBeGreaterThan(100_000);
    // Frames lost in a hop's attach window (between serving the snapshot and subscribing).
    expect(stats.windowLosses).toBeGreaterThan(200);
    expect(stats.firstSnapshotFailures).toBeGreaterThan(400);
    expect(stats.convergedAfterFailedSnapshot).toBe(stats.firstSnapshotFailures);
  }, 300_000);
});
