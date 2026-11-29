import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { LiveLogSource } from '../live/log/source';
import { ReplicaLog } from '../live/replica/log';
import { LiveStateSource } from '../live/state/source';
import type { LiveSource, LiveUpdate } from './channel';
import { connect } from './connect';
import type { Controller } from './controller';
import { isWireMessage, type WireMessage } from './protocol';
import { serve } from './serve';
import { streamTransport } from './transports/stream';

const decoder = new TextDecoder();

/**
 * A byte link from server to client that the test drives. Writes go into the link's buffer and
 * report a full stream past `highWaterMark`, like a Node socket; `deliver(bytes)` moves bytes to
 * the client and emits `drain` once the buffer is below the mark again.
 */
function link(highWaterMark: number, now: () => number) {
  const clientInput = new EventEmitter();
  const drains = new Set<() => void>();
  const failures = new Set<() => void>();
  const chunks: Uint8Array[] = [];
  let buffered = 0;
  let needsDrain = false;
  let written = 0;
  const frames: { bytes: number; message: WireMessage; writtenAt: number }[] = [];
  const output = {
    write(chunk: string | Uint8Array) {
      const bytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk;
      chunks.push(bytes);
      buffered += bytes.byteLength;
      written += bytes.byteLength;
      frames.push({ bytes: bytes.byteLength, message: decodeFrame(bytes), writtenAt: now() });
      if (buffered >= highWaterMark) needsDrain = true;
      return buffered < highWaterMark;
    },
    on(event: 'drain' | 'error' | 'close', cb: () => void) {
      if (event === 'drain') drains.add(cb);
      else failures.add(cb);
      return output;
    },
  };
  return {
    clientInput,
    output,
    frames,
    get written() {
      return written;
    },
    get buffered() {
      return buffered;
    },
    /** The output stream errors (the input stays open, as with stdio). */
    failOutput() {
      for (const cb of failures) cb();
    },
    /** Moves up to `limit` bytes to the client. */
    deliver(limit = Number.POSITIVE_INFINITY) {
      let left = limit;
      while (left > 0 && chunks.length > 0) {
        const head = chunks[0]!;
        const take = Math.min(left, head.byteLength);
        clientInput.emit('data', head.subarray(0, take));
        if (take === head.byteLength) chunks.shift();
        else chunks[0] = head.subarray(take);
        buffered -= take;
        left -= take;
      }
      if (needsDrain && buffered < highWaterMark) {
        needsDrain = false;
        for (const cb of drains) cb();
      }
    },
  };
}

function decodeFrame(frame: Uint8Array): WireMessage {
  const length = frame[1]! * 0x1000000 + ((frame[2]! << 16) | (frame[3]! << 8) | frame[4]!);
  const message: unknown = JSON.parse(decoder.decode(frame.subarray(5, 5 + length)));
  if (!isWireMessage(message)) throw new Error('not a wire message');
  return message;
}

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

async function settleIo(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

type HarnessOptions = {
  sessions: number;
  highWaterMark?: number;
  maxAgeMs?: number;
  maxBytes?: number;
  quantumBytes?: number;
  suppressMs?: number;
  resyncLogTailBytes?: number;
  minAgeDropBytes?: number;
};

function harness(options: HarnessOptions) {
  let now = 0;
  const sources = new Map<string, LiveLogSource>();
  const emittedAt = new Map<string, number>();
  const topics: string[] = [];
  for (let index = 0; index < options.sessions; index += 1) {
    const topic = `log:${index}`;
    const source = new LiveLogSource({ generation: 1 });
    source.subscribe((update) => emittedAt.set(`${topic}#${update.sequence}`, now));
    sources.set(topic, source);
    topics.push(topic);
  }
  const controller: Controller = {
    call: async () => undefined,
    resolveLive: (topic) => sources.get(topic) ?? null,
    acquireLive: (topic) => {
      const source = sources.get(topic);
      return source ? { ready: async () => source, release: async () => {} } : null;
    },
    liveTopicKind: (topic) => (sources.has(topic) ? 'liveLog' : undefined),
  };

  const serverToClient = link(options.highWaterMark ?? 2_048, () => now);
  const serverInput = new EventEmitter();
  const clientOutput = {
    write(chunk: string | Uint8Array) {
      queueMicrotask(() => serverInput.emit('data', chunk));
      return true;
    },
  };
  const drops: Array<{ lane: string; bytes: number }> = [];
  const logger = {
    warn: (message: string, data?: { lane: string; bytes: number }) => {
      if (message === 'Wire outbound backlog dropped' && data) drops.push(data);
    },
    debug: () => {},
    info: () => {},
    error: () => {},
    child: () => logger,
  };
  const serverTransport = streamTransport(serverInput as never, serverToClient.output);
  let encoded = 0;
  const outbound = serverTransport.outbound!;
  const encode = outbound.encode;
  outbound.encode = (message) => {
    const frame = encode(message);
    encoded += frame.byteLength;
    return frame;
  };
  const stop = serve(serverTransport, controller, {
    logger: logger as never,
    outbound: {
      clock: { now: () => now },
      maxAgeMs: options.maxAgeMs ?? 300,
      maxBytes: options.maxBytes ?? 8_192,
      quantumBytes: options.quantumBytes ?? 512,
      suppressMs: options.suppressMs ?? 1_000,
      minAgeDropBytes: options.minAgeDropBytes ?? 0,
      resyncLogTailBytes: options.resyncLogTailBytes,
    },
  });
  const connection = connect(streamTransport(serverToClient.clientInput as never, clientOutput), {
    callTimeoutMs: 0,
  });
  const viewers = topics.map(
    (topic) =>
      new ReplicaLog({
        topic,
        snapshot: () => connection.snapshot(topic),
        attach: (push: never, attachOptions: never) =>
          connection.attach(topic, push, attachOptions),
      } as never)
  );

  return {
    sources,
    topics,
    viewers,
    link: serverToClient,
    drops,
    emittedAt,
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
    /** Bytes encoded but neither written to the link nor dropped: what the server holds. */
    queuedBytes() {
      const dropped = drops.reduce((total, drop) => total + drop.bytes, 0);
      return encoded - serverToClient.written - dropped;
    },
    async settle() {
      for (let round = 0; round < 50; round += 1) {
        // Each delivery can drain the stream and let the server write more.
        while (serverToClient.buffered > 0) serverToClient.deliver();
        await settleIo();
        if (
          serverToClient.buffered === 0 &&
          topics.every(
            (topic, index) => viewers[index]!.text() === sources.get(topic)!.snapshot().data.text
          )
        ) {
          return;
        }
      }
    },
    close() {
      for (const viewer of viewers) void viewer.dispose();
      connection.dispose();
      stop();
    },
  };
}

describe('serve over a stream with backpressure', () => {
  it('lets a quiet session overtake busy sessions whose output is queued', async () => {
    const quantum = 1_024;
    const h = harness({ sessions: 3, quantumBytes: quantum, maxBytes: 1 << 20, maxAgeMs: 60_000 });
    await h.settle();
    const [busyA, busyB, quiet] = h.topics.map((topic) => h.sources.get(topic)!);
    for (let index = 0; index < 200; index += 1) {
      busyA!.append(`a${index} ${'x'.repeat(200)}\n`);
      busyB!.append(`b${index} ${'y'.repeat(200)}\n`);
    }
    const framesBefore = h.link.frames.length;
    quiet!.append('typed-key');
    const isQuiet = (frame: (typeof h.link.frames)[number]) =>
      frame.message.kind === 'update' && frame.message.topic === 'log:2';
    expect(h.link.frames.some(isQuiet)).toBe(false);
    while (!h.link.frames.some(isQuiet)) h.link.deliver(4_096);
    const position = h.link.frames.findIndex(isQuiet);
    const writtenAhead = h.link.frames
      .slice(framesBefore, position)
      .reduce((total, frame) => total + frame.bytes, 0);
    const largestFrame = Math.max(...h.link.frames.map((frame) => frame.bytes));
    // About 90 KB is queued; the quiet key waits behind at most one quantum per busy lane.
    expect(h.queuedBytes() + writtenAhead).toBeGreaterThan(50_000);
    expect(writtenAhead).toBeLessThanOrEqual(2 * (quantum + largestFrame));
    await h.settle();
    expect(h.drops).toEqual([]);
    for (const [index, topic] of h.topics.entries()) {
      expect(h.viewers[index]!.text()).toBe(h.sources.get(topic)!.snapshot().data.text);
    }
    h.close();
  });

  it('drops an old backlog, resyncs the viewer from a snapshot and loses nothing it still has', async () => {
    const h = harness({ sessions: 2, maxAgeMs: 300 });
    await h.settle();
    const busy = h.sources.get('log:0')!;
    for (let index = 0; index < 50; index += 1) busy.append(`line ${index} ${'z'.repeat(100)}\n`);
    h.advance(400);
    busy.append('after the bound\n');
    expect(h.drops).toEqual([expect.objectContaining({ lane: 'log:log:0' })]);
    expect(
      h.link.frames.some(
        (frame) => frame.message.kind === 'topic-gap' && frame.message.topic === 'log:0'
      )
    ).toBe(false);
    await h.settle();
    expect(
      h.link.frames.some(
        (frame) => frame.message.kind === 'topic-gap' && frame.message.topic === 'log:0'
      )
    ).toBe(true);
    expect(h.viewers[0]!.text()).toBe(busy.snapshot().data.text);
    expect(h.viewers[0]!.text()).toContain('line 49');
    expect(h.viewers[0]!.text().endsWith('after the bound\n')).toBe(true);
    h.close();
  });

  it('resyncs a dropped log with a bounded tail, at a line start, and keeps the screen current', async () => {
    const h = harness({ sessions: 1, maxAgeMs: 300, resyncLogTailBytes: 2_000 });
    await h.settle();
    const log = h.sources.get('log:0')!;
    for (let index = 0; index < 200; index += 1) log.append(`row ${index} ${'w'.repeat(60)}\n`);
    h.advance(400);
    log.append('final prompt> ');
    expect(h.drops).toHaveLength(1);
    await h.settle();
    const text = h.viewers[0]!.text();
    const full = log.snapshot().data.text;
    // The viewer missed more than the tail: it reset to the tail and caught up from there.
    expect(text.length).toBeLessThan(full.length);
    expect(full.endsWith(text)).toBe(true);
    expect(text.startsWith('row ')).toBe(true);
    expect(text.endsWith('final prompt> ')).toBe(true);
    const snapshots = h.link.frames.filter(
      (frame) => frame.message.kind === 'result' && frame.bytes > 1_000
    );
    expect(Math.max(...snapshots.map((frame) => frame.bytes))).toBeLessThan(2_000 + 512);
    h.close();
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'randomized: sessions at random rates over a link that stalls (seed %i)',
    async (seed) => {
      const random = rng(seed);
      const maxAgeMs = 300;
      const maxBytes = 8_192;
      const h = harness({ sessions: 2 + Math.floor(random() * 5), maxAgeMs, maxBytes });
      await h.settle();
      const rates = h.topics.map(() => random());
      let stalled = false;
      let maxFrame = 0;
      for (let step = 0; step < 250; step += 1) {
        h.advance(Math.floor(random() * 120));
        for (const [index, topic] of h.topics.entries()) {
          if (random() < rates[index]! * 0.6) {
            const size = 1 + Math.floor(random() * 600);
            h.sources.get(topic)!.append(`${topic}:${step}:${'.'.repeat(size)}\n`);
          }
        }
        if (random() < 0.08) stalled = !stalled;
        if (!stalled) h.link.deliver(Math.floor(random() * 6_000));
        await settleIo(2);

        for (const frame of h.link.frames) {
          if (frame.message.kind === 'update') maxFrame = Math.max(maxFrame, frame.bytes);
        }
        // Memory: per session, at most the bound plus one update frame, a gap and a snapshot
        // reply (which carries the session's retained text).
        const limit = h.topics.reduce(
          (total, topic) =>
            total +
            maxBytes +
            maxFrame +
            1_024 +
            Math.ceil(h.sources.get(topic)!.snapshot().data.text.length * 1.2),
          0
        );
        expect(h.queuedBytes()).toBeLessThanOrEqual(limit);
      }
      // No update was written after waiting longer than the bound in the server's queue.
      const late = h.link.frames.filter((frame) => {
        if (frame.message.kind !== 'update') return false;
        const at = h.emittedAt.get(`${frame.message.topic}#${frame.message.update.sequence}`);
        return at !== undefined && frame.writtenAt - at > maxAgeMs;
      });
      expect(late).toEqual([]);
      await h.settle();
      for (const [index, topic] of h.topics.entries()) {
        expect(h.viewers[index]!.text()).toBe(h.sources.get(topic)!.snapshot().data.text);
      }
      h.close();
    }
  );

  it.each([1, 2, 3, 4])(
    'randomized: nothing is dropped when the link never stalls (seed %i)',
    async (seed) => {
      const random = rng(seed + 100);
      const h = harness({ sessions: 3 + Math.floor(random() * 4) });
      await h.settle();
      const updatesBefore = h.link.frames.filter((frame) => frame.message.kind === 'update').length;
      let appended = 0;
      for (let step = 0; step < 200; step += 1) {
        h.advance(Math.floor(random() * 50));
        for (const topic of h.topics) {
          if (random() < 0.5) {
            h.sources
              .get(topic)!
              .append(`${topic}:${step}:${'.'.repeat(Math.floor(random() * 400))}\n`);
            appended += 1;
          }
        }
        h.link.deliver();
        await settleIo(2);
      }
      await h.settle();
      expect(h.drops).toEqual([]);
      expect(h.link.frames.some((frame) => frame.message.kind === 'topic-gap')).toBe(false);
      const updates = h.link.frames.filter((frame) => frame.message.kind === 'update').length;
      expect(updates - updatesBefore).toBe(appended);
      for (const [index, topic] of h.topics.entries()) {
        expect(h.viewers[index]!.text()).toBe(h.sources.get(topic)!.snapshot().data.text);
      }
      h.close();
    }
  );

  /** A server with one log and one live-state topic over a link the test drives. */
  function mixed(highWaterMark = 64) {
    const now = 0;
    const log = new LiveLogSource({ generation: 1 });
    const records = new LiveStateSource<{ ids: string[] }>({ ids: [] }, 1);
    const sources = new Map<string, LiveSource>([
      ['log:0', log],
      ['records', records],
    ]);
    const controller: Controller = {
      call: async (path, input) => {
        if (path !== 'create') return undefined;
        // As a host-side create does: the record update is emitted before the call returns.
        const id = (input as { id: string }).id;
        records.produce((draft) => {
          draft.ids.push(id);
        });
        return { id };
      },
      resolveLive: (topic) => sources.get(topic) ?? null,
      acquireLive: (topic) => {
        const source = sources.get(topic);
        return source ? { ready: async () => source, release: async () => {} } : null;
      },
      liveTopicKind: (topic) => (topic === 'log:0' ? 'liveLog' : 'liveModel'),
    };
    const serverToClient = link(highWaterMark, () => now);
    const serverInput = new EventEmitter();
    const clientOutput = {
      write(chunk: string | Uint8Array) {
        queueMicrotask(() => serverInput.emit('data', chunk));
        return true;
      },
    };
    const stop = serve(streamTransport(serverInput as never, serverToClient.output), controller, {
      outbound: { clock: { now: () => now }, quantumBytes: 64 },
    });
    const connection = connect(streamTransport(serverToClient.clientInput as never, clientOutput), {
      callTimeoutMs: 0,
    });
    return { log, records, serverInput, link: serverToClient, connection, stop };
  }

  async function attached(
    h: ReturnType<typeof mixed>,
    topic: string,
    push: (update: LiveUpdate) => void
  ) {
    const pending = h.connection.attach(topic, push);
    for (let round = 0; round < 10; round += 1) {
      while (h.link.buffered > 0) h.link.deliver();
      await settleIo();
    }
    return await pending;
  }

  it('a create result never reaches the client before an older record update (review)', async () => {
    const h = mixed();
    const seen: number[] = [];
    await attached(h, 'log:0', () => {});
    await attached(h, 'records', (update) => seen.push(update.sequence));
    // Back the link up with log output, then queue a record update from before the create.
    for (let index = 0; index < 10; index += 1) h.log.append(`${'z'.repeat(80)}\n`);
    h.records.produce((draft) => {
      draft.ids.push('older');
    });
    let seenAtResult: number[] | undefined;
    const created = h.connection.call('create', { id: 'new' }).then(() => {
      seenAtResult = [...seen];
    });
    await settleIo();
    while (h.link.buffered > 0 || seenAtResult === undefined) {
      h.link.deliver(64);
      await settleIo();
    }
    await created;
    // Both record updates, the older one first, were applied before the create's result.
    expect(seenAtResult).toEqual([1, 2]);
    h.connection.dispose();
    h.stop();
  });

  it('an output error ends the connection and drops the queue, though the input stays open', async () => {
    const h = mixed();
    await attached(h, 'log:0', () => {});
    for (let index = 0; index < 10; index += 1) h.log.append(`${'q'.repeat(80)}\n`);
    const framesAtDisconnect = h.link.frames.length;
    h.link.failOutput();
    h.link.deliver();
    await settleIo();
    expect(h.link.frames.length).toBe(framesAtDisconnect);
    h.connection.dispose();
    h.stop();
  });

  it('late output from a superseded attachment is not sent', async () => {
    const callbacks: Array<(update: LiveUpdate) => void> = [];
    const log = new LiveLogSource({ generation: 1 });
    // A source that can still call a subscriber after it unsubscribed, as a forwarded one can.
    const leaky: LiveSource = {
      snapshot: () => log.snapshot(),
      subscribe: (cb) => {
        callbacks.push(cb);
        return () => {};
      },
    };
    const controller: Controller = {
      call: async () => undefined,
      resolveLive: () => leaky,
      acquireLive: () => ({ ready: async () => leaky, release: async () => {} }),
      liveTopicKind: () => 'liveLog',
    };
    const serverToClient = link(1 << 20, () => 0);
    const serverInput = new EventEmitter();
    const stop = serve(streamTransport(serverInput as never, serverToClient.output), controller);
    const connection = connect(
      streamTransport(serverToClient.clientInput as never, {
        write(chunk: string | Uint8Array) {
          queueMicrotask(() => serverInput.emit('data', chunk));
          return true;
        },
      }),
      { callTimeoutMs: 0 }
    );
    const detach = connection.attach('log:0', () => {});
    await settleIo();
    serverToClient.deliver();
    (await detach)();
    await settleIo();
    const before = serverToClient.frames.length;
    log.append('late');
    callbacks[0]!({
      generation: 1,
      baseSequence: 0,
      sequence: 1,
      timestamp: 0,
      delta: { chunk: 'late' },
    });
    expect(
      serverToClient.frames.slice(before).filter((frame) => frame.message.kind === 'update')
    ).toEqual([]);
    connection.dispose();
    stop();
  });

  it('a non-retrying error on a backed-up log is delivered once; its queued updates are not (review)', async () => {
    const log = new LiveLogSource({ generation: 1 });
    let fail: ((error: unknown, context: { retrying: boolean }) => void) | undefined;
    const source: LiveSource = {
      snapshot: () => log.snapshot(),
      subscribe: (cb, options) => {
        fail = options?.onError;
        return log.subscribe(cb);
      },
    };
    const controller: Controller = {
      call: async () => undefined,
      resolveLive: () => source,
      acquireLive: () => ({ ready: async () => source, release: async () => {} }),
      liveTopicKind: () => 'liveLog',
    };
    const serverToClient = link(64, () => 0);
    const serverInput = new EventEmitter();
    const stop = serve(streamTransport(serverInput as never, serverToClient.output), controller);
    const connection = connect(
      streamTransport(serverToClient.clientInput as never, {
        write(chunk: string | Uint8Array) {
          queueMicrotask(() => serverInput.emit('data', chunk));
          return true;
        },
      }),
      { callTimeoutMs: 0 }
    );
    const attaching = connection.attach('log:0', () => {});
    for (let round = 0; round < 5; round += 1) {
      while (serverToClient.buffered > 0) serverToClient.deliver();
      await settleIo();
    }
    await attaching;
    // Back the stream up: the first line is written, the rest queue in the log's lane.
    for (let index = 0; index < 10; index += 1) log.append(`${'u'.repeat(80)}\n`);
    const before = serverToClient.frames.length;
    fail!(new Error('source gone'), { retrying: false });
    while (serverToClient.buffered > 0) serverToClient.deliver();
    await settleIo();
    const after = serverToClient.frames.slice(before).map((frame) => frame.message);
    expect(after.filter((message) => message.kind === 'topic-error')).toEqual([
      expect.objectContaining({ topic: 'log:0', retrying: false }),
    ]);
    expect(after.filter((message) => message.kind === 'update')).toEqual([]);
    connection.dispose();
    stop();
  });
});
