import { EventEmitter } from 'node:events';
import { err, ok } from '@emdash/shared';
import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LiveLogSource } from '../live/log/source';
import { ReplicaJob } from '../live/replica/job';
import { ReplicaLog } from '../live/replica/log';
import { ReplicaState } from '../live/replica/state';
import { LiveStateSource } from '../live/state/source';
import { client } from '../rpc/client';
import { createController } from '../rpc/controller';
import type { LiveSource } from './channel';
import { connect } from './connect';
import type { Controller, LiveTopicKind } from './controller';
import { defineContract, downloadFile, uploadFile } from './define';
import { WireError } from './protocol';
import { serve } from './serve';
import { replaceableTransport } from './transports/replaceable';
import { streamTransport } from './transports/stream';

/**
 * Seeded random mixes of everything that can be too large on the desktop <-> workspace-server
 * stream (requests, replies, error replies, live model values, log chunks, job results, blob
 * errors), interleaved with injected disconnects and calls made while down. Invariants:
 * every call, subscription and transfer reaches exactly one terminal outcome; nothing retries
 * without bound; only injected disconnects happen; nothing is left registered at the end.
 */

const MiB = 1024 * 1024;
const PLAIN_OVER = 'x'.repeat(16 * MiB + 16);
const QUOTES_OVER = '"'.repeat(8 * MiB + 16); // 16 MiB + 32 bytes once escaped
const HUGE_ERROR = 'E'.repeat(17 * MiB);
const SEEDS = Number(process.env['WIRE_OVERSIZED_SEEDS'] ?? 12);
const OPS = Number(process.env['WIRE_OVERSIZED_OPS'] ?? 60);

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function settle(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function* bytes(data: Uint8Array): AsyncIterable<Uint8Array> {
  yield data;
}

async function* failing(): AsyncIterable<Uint8Array> {
  yield new Uint8Array([1]);
  throw new Error(HUGE_ERROR);
}

const blobs = defineContract({
  download: downloadFile({ input: z.object({ fail: z.boolean() }), error: z.object({}) }),
  upload: uploadFile({
    input: z.object({}),
    result: z.object({ bytes: z.number() }),
    error: z.object({ message: z.string() }),
  }),
});

type Outcome = { kind: string; settled: number; result?: string };

function world(seed: number, maxHeldCalls: number) {
  const random = rng(seed);
  const clock = createManualClock();
  const model = new LiveStateSource<{ text: string }>({ text: 'start' }, 1);
  const log = new LiveLogSource({ generation: 1 });
  const jobs = new Map<string, LiveStateSource<Record<string, unknown>>>();
  let activeHandlers = 0;
  let activeSubscriptions = 0;
  let snapshots = 0;
  const slow: Array<() => void> = [];
  /** Runs once, right after the server took the next model snapshot (see the shrink operation). */
  const hooks: { afterModelSnapshot?: () => void } = {};

  const counted = (source: LiveSource): LiveSource => ({
    snapshot: () => {
      snapshots += 1;
      const taken = source.snapshot();
      if (source === model && hooks.afterModelSnapshot) {
        const hook = hooks.afterModelSnapshot;
        hooks.afterModelSnapshot = undefined;
        hook();
      }
      return taken;
    },
    subscribe: (cb, options) => {
      activeSubscriptions += 1;
      const unsubscribe = source.subscribe(cb, options) as () => void;
      let open = true;
      return () => {
        if (!open) return;
        open = false;
        activeSubscriptions -= 1;
        unsubscribe();
      };
    },
  });
  const topics = (topic: string): { source: LiveSource; kind: LiveTopicKind } | undefined => {
    if (topic === 'model') return { source: counted(model), kind: 'liveModel' };
    if (topic === 'log') return { source: counted(log), kind: 'liveLog' };
    const job = jobs.get(topic);
    return job ? { source: counted(job), kind: 'liveJob' } : undefined;
  };
  const blobController = createController(blobs, {
    download: ({ fail }) =>
      ok({
        meta: { name: 'f', mimeType: 'application/octet-stream' },
        source: fail ? failing() : bytes(new Uint8Array(3)),
      }),
    upload: async (_input, file) => {
      try {
        return ok({ bytes: (await file.bytes()).byteLength });
      } catch (error) {
        return err({ message: (error as Error).message.slice(0, 64) });
      }
    },
  }) as Controller;
  const controller: Controller = {
    async call(path, input, meta) {
      activeHandlers += 1;
      try {
        if (path === 'upload' || path === 'download')
          return await blobController.call(path, input, meta);
        if (path === 'echo') return typeof input === 'string' ? input.length : 0;
        if (path === 'big') return random() < 0.5 ? PLAIN_OVER : QUOTES_OVER;
        if (path === 'fail') throw new Error(HUGE_ERROR);
        if (path === 'slow') {
          await new Promise<void>((resolve) => {
            slow.push(resolve);
            meta?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return 'late';
        }
        throw new Error(`unknown ${path}`);
      } finally {
        activeHandlers -= 1;
      }
    },
    resolveLive: (topic) => topics(topic)?.source ?? null,
    acquireLive: (topic) => {
      const entry = topics(topic);
      return entry ? { ready: async () => entry.source, release: async () => {} } : null;
    },
    liveTopicKind: (topic) => topics(topic)?.kind,
  };

  // One physical channel = a pipe pair, a serve() session on the server and a stream transport
  // installed in the client's replaceable transport, as the supervisor does on (re)connect.
  const transport = replaceableTransport();
  const connection = connect(transport, { maxHeldCalls, callTimeoutMs: 0 });
  let observedDisconnects = 0;
  let injectedDisconnects = 0;
  transport.onDisconnect(() => (observedDisconnects += 1));
  let channel: { close(): void } | undefined;
  function open() {
    const toClient = new EventEmitter();
    const toServer = new EventEmitter();
    const writer = (target: EventEmitter) => ({
      write(chunk: string | Uint8Array) {
        queueMicrotask(() => target.emit('data', chunk));
        return true;
      },
      on() {},
    });
    const serverTransport = streamTransport(toServer as never, writer(toClient));
    const clientTransport = streamTransport(toClient as never, writer(toServer));
    const stop = serve(serverTransport, controller, { clock });
    transport.install(clientTransport);
    channel = {
      close() {
        toClient.emit('close');
        toServer.emit('close');
        stop();
      },
    };
  }
  open();
  return {
    random,
    clock,
    hooks,
    model,
    log,
    jobs,
    slow,
    connection,
    transport,
    api: client(blobs, connection),
    get activeHandlers() {
      return activeHandlers;
    },
    get activeSubscriptions() {
      return activeSubscriptions;
    },
    get snapshots() {
      return snapshots;
    },
    get disconnects() {
      return { observed: observedDisconnects, injected: injectedDisconnects };
    },
    get up() {
      return channel !== undefined;
    },
    disconnect() {
      if (!channel) return;
      injectedDisconnects += 1;
      channel.close();
      channel = undefined;
    },
    reconnect() {
      if (!channel) open();
    },
    stop() {
      channel?.close();
      channel = undefined;
    },
  };
}

async function run(seed: number, maxHeldCalls: number) {
  const w = world(seed, maxHeldCalls);
  const outcomes: Outcome[] = [];
  const track = (kind: string, promise: Promise<unknown>) => {
    const outcome: Outcome = { kind, settled: 0 };
    outcomes.push(outcome);
    promise.then(
      (value) => {
        outcome.settled += 1;
        outcome.result = `ok:${typeof value === 'object' ? JSON.stringify(value).slice(0, 40) : value}`;
      },
      (error: unknown) => {
        outcome.settled += 1;
        outcome.result = `err:${error instanceof WireError ? error.code : (error as Error).message.slice(0, 40)}`;
      }
    );
  };
  const handle = (topic: string) =>
    ({
      topic,
      snapshot: () => w.connection.snapshot(topic),
      attach: (push: never, options?: never) => w.connection.attach(topic, push, options),
    }) as never;
  const replica = new ReplicaState<{ text: string }>(handle('model'), { clock: w.clock });
  const modelErrors: WireError[] = [];
  replica.onError((error) => modelErrors.push(error));
  const logReplica = new ReplicaLog(handle('log'));
  await Promise.all([replica.ready, logReplica.ready]);
  const jobReplicas: ReplicaJob[] = [];
  const jobDef = { progress: z.unknown(), result: z.unknown(), error: z.unknown() };
  let jobs = 0;

  for (let op = 0; op < OPS; op += 1) {
    const r = w.random();
    if (r < 0.1) track('echo', w.connection.call('echo', 'hi'));
    else if (r < 0.16)
      track('big-request', w.connection.call('echo', w.random() < 0.5 ? PLAIN_OVER : QUOTES_OVER));
    else if (r < 0.22) track('big-reply', w.connection.call('big', {}));
    else if (r < 0.27) track('huge-error', w.connection.call('fail', {}));
    else if (r < 0.32) {
      const abort = new AbortController();
      track('slow', w.connection.call('slow', {}, { signal: abort.signal }));
      if (w.random() < 0.5) queueMicrotask(() => abort.abort());
    } else if (r < 0.37) w.slow.splice(0).forEach((resolve) => resolve());
    else if (r < 0.5) {
      const roll = w.random();
      const text = roll < 0.3 ? QUOTES_OVER : roll < 0.4 ? PLAIN_OVER : `v${op}`;
      w.model.replace({ text });
    } else if (r < 0.58)
      w.log.append(w.random() < 0.2 ? `${'\u001b'.repeat(3 * MiB)}\n` : `line ${op}\n`);
    else if (r < 0.64 && w.up) {
      // As in production, a job replica exists only once its start call succeeded (link up).
      const topic = `job:${jobs++}`;
      const big = w.random() < 0.5;
      w.jobs.set(
        topic,
        new LiveStateSource({ status: 'running', startedAt: 1, progress: [], progressCount: 0 }, 1)
      );
      const job = new ReplicaJob(
        { def: jobDef, handle: () => handle(topic), cancel: async () => {} } as never,
        topic
      );
      jobReplicas.push(job);
      track('job', job.result);
      await job.ready.catch(() => undefined);
      w.jobs.get(topic)?.replace({
        status: 'succeeded',
        startedAt: 1,
        finishedAt: 2,
        progress: [],
        result: big ? PLAIN_OVER : 'done',
      });
    } else if (r < 0.69) {
      track('upload', w.api.upload({}, { name: 'f', mimeType: 'text/plain', source: failing() }));
    } else if (r < 0.74) {
      track(
        'download',
        w.api
          .download({ fail: w.random() < 0.7 })
          .then((result): Promise<unknown> | unknown =>
            result.success ? result.data.bytes() : result
          )
      );
    } else if (r < 0.79 && w.up) {
      // The value is too large and a refresh fetches it; the value shrinks right after the server
      // took that snapshot: before its error reply goes out, or in the same tick as the reply.
      w.model.replace({ text: QUOTES_OVER });
      await settle(5);
      const small = `shrunk ${op}`;
      const sameTick = w.random() < 0.5;
      w.hooks.afterModelSnapshot = () => {
        if (sameTick) queueMicrotask(() => w.model.replace({ text: small }));
        else w.model.replace({ text: small });
      };
      track('refresh', replica.refresh());
      await settle(20);
      await w.clock.advanceBy(1_000);
      await settle(30);
      w.hooks.afterModelSnapshot = undefined;
      // No later change, reconnect or refresh: the shrink alone must have reached the replica.
      expect({ value: replica.current().text, stale: replica.stale }).toEqual({
        value: small,
        stale: false,
      });
    } else if (r < 0.84) w.disconnect();
    else if (r < 0.94) w.reconnect();
    else await w.clock.advanceBy(10_000);
    if (w.random() < 0.5) await settle(5);
  }

  // Quiesce: back up, every slow handler released, all deliveries done.
  w.reconnect();
  await settle(60);
  w.slow.splice(0).forEach((resolve) => resolve());
  await settle(60);
  // Let the replicas catch the final values (a reattach resync, or a gap after shrinking).
  await w.clock.advanceBy(10_000);
  await settle(60);

  // Exactly one terminal outcome for every call and transfer.
  const unsettled = outcomes.filter((outcome) => outcome.settled !== 1);
  expect(unsettled).toEqual([]);
  // Oversized requests never reach the server and fail as too large (or as down while down).
  for (const outcome of outcomes.filter((o) => o.kind === 'big-request')) {
    expect(['err:TOO_LARGE', 'err:DISCONNECTED']).toContain(outcome.result);
  }
  for (const outcome of outcomes.filter((o) => o.kind === 'big-reply' || o.kind === 'job')) {
    expect(outcome.result).not.toBe('err:TIMEOUT');
  }

  // The model subscription: either fresh with the source's value, or too large (reported).
  const value = w.model.snapshot().data as { text: string };
  const tooLarge = value.text.length > 1024;
  if (tooLarge) {
    expect({ stale: replica.stale, reported: modelErrors.length > 0 }).toEqual({
      stale: true,
      reported: true,
    });
  } else {
    expect({ current: replica.current().text.slice(0, 20), stale: replica.stale }).toEqual({
      current: value.text.slice(0, 20),
      stale: false,
    });
  }
  // The log subscription ends with the source's last line.
  const sourceText = (w.log.snapshot().data as { text: string }).text;
  // The source retains only its bounded tail; the replica must end with exactly that tail.
  const tail = sourceText.slice(-24);
  expect({ logEndsWithSource: logReplica.text().endsWith(tail), tail }).toEqual({
    logEndsWithSource: true,
    tail,
  });

  // No retry without bound: with nothing changing, no snapshot is requested any more.
  const quiet = w.snapshots;
  await w.clock.advanceBy(600_000);
  await settle(60);
  expect(w.snapshots).toBe(quiet);

  // Only the injected disconnects happened.
  expect(w.disconnects.observed).toBe(w.disconnects.injected);

  // Nothing left registered.
  await replica.dispose();
  await logReplica.dispose();
  await Promise.all(jobReplicas.map((job) => job.dispose()));
  await settle(30);
  expect(w.activeHandlers).toBe(0);
  expect(w.activeSubscriptions).toBe(0);
  w.connection.dispose();
  w.stop();
  return {
    calls: outcomes.length,
    disconnects: w.disconnects.injected,
    byKind: outcomes.reduce<Record<string, number>>((counts, outcome) => {
      counts[outcome.kind] = (counts[outcome.kind] ?? 0) + 1;
      return counts;
    }, {}),
  };
}

describe('oversized messages under random mixes and disconnects', () => {
  const totals = { runs: 0, calls: 0, disconnects: 0, byKind: {} as Record<string, number> };
  for (const maxHeldCalls of [0, 50]) {
    for (let seed = 1; seed <= SEEDS / 2; seed += 1) {
      it(`seed ${seed}, maxHeldCalls ${maxHeldCalls}`, async () => {
        const result = await run(seed * 7919 + maxHeldCalls, maxHeldCalls);
        totals.runs += 1;
        totals.calls += result.calls;
        totals.disconnects += result.disconnects;
        for (const [kind, count] of Object.entries(result.byKind)) {
          totals.byKind[kind] = (totals.byKind[kind] ?? 0) + count;
        }
      }, 60_000);
    }
  }
  it('reports totals', () => {
    console.info('oversized random totals', JSON.stringify(totals));
    expect(totals.runs).toBe(SEEDS);
  });
});
