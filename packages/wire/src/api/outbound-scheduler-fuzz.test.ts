import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { LiveLogSource } from '../live/log/source';
import { ReplicaLog } from '../live/replica/log';
import { LiveStateSource } from '../live/state/source';
import { trimLiveLogSnapshot } from './channel';
import { connect } from './connect';
import type { Controller } from './controller';
import { createOutboundScheduler, type OutboundDropEvent } from './outbound-scheduler';
import { isWireMessage, type WireMessage, type WireOutbound } from './protocol';
import { serve } from './serve';
import { streamTransport } from './transports/stream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function randInt(rng: () => number, maxExclusive: number): number {
  return Math.floor(rng() * maxExclusive);
}

function decodeWireFrame(frame: Uint8Array): WireMessage {
  const length = frame[1]! * 0x1000000 + ((frame[2]! << 16) | (frame[3]! << 8) | frame[4]!);
  const message: unknown = JSON.parse(decoder.decode(frame.subarray(5, 5 + length)));
  if (!isWireMessage(message)) throw new Error('not a wire message');
  return message;
}

async function settleMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

async function settleIo(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await settleMicrotasks(8);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Seeded interleavings of the scheduler alone (after the review of #3497). Ordered frames (results,
 * live state) and three live-log lanes; random stalls, partial drains, clock jumps, snapshot
 * requests (resume + result), detach with re-attach, and dispose. Invariants:
 * - non-log frames leave in exactly the order they were posted;
 * - per log lane, frames leave in post order, and two gaps are never written back to back
 *   (at most one unsent gap);
 * - no update, gap or error of a detached attachment is written;
 * - nothing is written after dispose;
 * - a log lane's queued updates never exceed the size bound;
 * - every result posted before dispose is written exactly once;
 * - every non-retrying topic-error is written, unless the connection ends first.
 */
describe('seeded interleavings: createOutboundScheduler', () => {
  it('keeps every invariant across 3,000 seeds', () => {
    const failures: string[] = [];
    let totalDrops = 0;
    let totalDetaches = 0;
    let totalStallSteps = 0;

    for (let seed = 1; seed <= 3_000 && failures.length < 10; seed += 1) {
      const rng = makeRng(seed);
      const fail = (message: string) => failures.push(`seed ${seed}: ${message}`);
      let now = 0;
      let writable = true;
      let budget = Number.POSITIVE_INFINITY;
      let disposed = false;
      const drains = new Set<() => void>();
      const logLanes = ['log:a', 'log:b', 'log:c'];
      const attach = new Map(logLanes.map((lane) => [lane, 1]));
      const detached = new Map(logLanes.map((lane) => [lane, new Set<string>()]));
      /** Where each posted frame belongs, by post index (carried in the message). */
      const lanesByIndex = new Map<number, string>();
      const postedOrdered: number[] = [];
      const postedResults: string[] = [];
      /** Non-retrying errors: always written unless the connection ends first. */
      const postedEnds: string[] = [];
      const writtenEnds: string[] = [];
      const writtenOrdered: number[] = [];
      const writtenResults: string[] = [];
      const lastIndexByLane = new Map<string, number>();
      /** Gaps written per lane, and for each built gap the count when it was built. */
      const gapsWritten = new Map<string, number>();
      const gapsWrittenWhenBuilt = new Map<number, number>();
      let gapsBuilt = 0;
      let posted = 0;

      const indexOf = (message: WireMessage): number | undefined => {
        if (message.kind === 'update') return message.update.timestamp;
        if (message.kind === 'result') return (message as { value: number }).value;
        if (message.kind === 'topic-error') return Number(message.error.message);
        return undefined;
      };
      const outbound: WireOutbound = {
        encode: (message) => encoder.encode(JSON.stringify(message)),
        write(frame) {
          const message = JSON.parse(decoder.decode(frame)) as WireMessage;
          if (disposed) fail(`${message.kind} written after dispose`);
          if (message.kind === 'result') writtenResults.push(message.id);
          const ends = message.kind === 'topic-error' && !message.retrying;
          if (ends) writtenEnds.push(message.error.message);
          const index = indexOf(message);
          const lane =
            index === undefined ? (message as { topic: string }).topic : lanesByIndex.get(index)!;
          if (lane === 'ordered') {
            writtenOrdered.push(index!);
          } else {
            const scoped = message.kind !== 'result';
            const attachId = (message as { attachId?: string }).attachId;
            if (scoped && !ends && attachId && detached.get(lane)!.has(attachId)) {
              fail(`${message.kind} of detached ${lane}@${attachId} written`);
            }
            if (index !== undefined) {
              if (index < (lastIndexByLane.get(lane) ?? 0))
                fail(`${lane} wrote ${index} out of order`);
              lastIndexByLane.set(lane, index);
            }
            if (message.kind === 'topic-gap') {
              // At most one unsent gap: no other gap of this lane was written since it was built.
              const count = gapsWritten.get(lane) ?? 0;
              const n = (message as { n?: number }).n;
              if (n !== undefined && gapsWrittenWhenBuilt.get(n) !== count) {
                fail(`${lane} had two unsent gaps`);
              }
              gapsWritten.set(lane, count + 1);
            }
          }
          budget -= 1;
          return writable && budget > 0;
        },
        onDrain(cb) {
          drains.add(cb);
          return () => drains.delete(cb);
        },
      };
      const drain = (frames: number) => {
        budget = frames;
        writable = true;
        for (const cb of [...drains]) cb();
        budget = Number.POSITIVE_INFINITY;
      };
      const maxBytes = 1_500;
      const scheduler = createOutboundScheduler(outbound, {
        clock: { now: () => now },
        quantumBytes: 250,
        maxAgeMs: 3_000,
        minAgeDropBytes: 200,
        maxBytes,
        suppressMs: 10_000,
        onDrop: () => {
          totalDrops += 1;
        },
      });
      const disposeAt = seed % 7 === 0 ? 5 + randInt(rng, 60) : -1;

      for (let step = 0; step < 70; step += 1) {
        if (step === disposeAt) {
          disposed = true;
          scheduler.dispose();
        }
        if (!writable) totalStallSteps += 1;
        const roll = rng();
        const lane = logLanes[randInt(rng, logLanes.length)]!;
        const attachId = `a${attach.get(lane)}`;
        const index = ++posted;
        if (roll < 0.34) {
          lanesByIndex.set(index, lane);
          scheduler.sendDroppable(
            lane,
            {
              kind: 'update',
              topic: lane,
              attachId,
              update: {
                generation: 1,
                baseSequence: index - 1,
                sequence: index,
                timestamp: index,
                delta: { chunk: 'x'.repeat(10 + randInt(rng, 400)) },
              },
            },
            () => {
              const n = ++gapsBuilt;
              gapsWrittenWhenBuilt.set(n, gapsWritten.get(lane) ?? 0);
              return {
                kind: 'topic-gap',
                topic: lane,
                attachId: `a${attach.get(lane)}`,
                n,
              } as WireMessage;
            }
          );
        } else if (roll < 0.46) {
          // A live-state update: the ordered lane.
          lanesByIndex.set(index, 'ordered');
          if (!disposed) postedOrdered.push(index);
          scheduler.send({
            kind: 'update',
            topic: 'state',
            update: { generation: 1, baseSequence: 0, sequence: 1, timestamp: index, delta: [] },
          });
        } else if (roll < 0.56) {
          // A call result: the ordered lane.
          lanesByIndex.set(index, 'ordered');
          if (!disposed) {
            postedOrdered.push(index);
            postedResults.push(`r${index}`);
          }
          scheduler.send({ kind: 'result', id: `r${index}`, ok: true, value: index });
        } else if (roll < 0.66) {
          if (writable) writable = false;
          else if (rng() < 0.5) drain(1 + randInt(rng, 4));
          else drain(Number.POSITIVE_INFINITY);
        } else if (roll < 0.74) {
          now += randInt(rng, 12_000);
        } else if (roll < 0.86) {
          // The client fetches the log's snapshot: resume, then the result in the log's lane.
          lanesByIndex.set(index, lane);
          scheduler.resume(lane);
          if (!disposed) postedResults.push(`r${index}`);
          scheduler.send({ kind: 'result', id: `r${index}`, ok: true, value: index }, lane);
        } else if (roll < 0.92) {
          // A source error for the current attachment. A retrying one is scoped to it; a
          // non-retrying one ends it, and serve() detaches right after posting it.
          lanesByIndex.set(index, lane);
          const retrying = rng() < 0.6;
          if (!retrying && !disposed) postedEnds.push(String(index));
          scheduler.send(
            {
              kind: 'topic-error',
              topic: lane,
              attachId,
              error: { code: 'HANDLER_ERROR', message: String(index) },
              retrying,
            },
            lane
          );
          if (!retrying) {
            scheduler.discard(lane);
            detached.get(lane)!.add(attachId);
            attach.set(lane, attach.get(lane)! + 1);
          }
        } else {
          // Detach, then re-attach with a new attach id.
          scheduler.discard(lane);
          detached.get(lane)!.add(attachId);
          attach.set(lane, attach.get(lane)! + 1);
          totalDetaches += 1;
        }
        for (const log of logLanes) {
          if (scheduler.queuedBytes(log) > maxBytes) {
            fail(`step ${step}: ${log} holds ${scheduler.queuedBytes(log)} B of updates`);
          }
        }
      }

      if (!disposed) {
        drain(Number.POSITIVE_INFINITY);
        if (scheduler.queuedBytes() !== 0)
          fail(`${scheduler.queuedBytes()} B queued after a full drain`);
      }
      // Non-log frames leave in post order: all of them, or a prefix if the queue was disposed.
      const expected = disposed ? postedOrdered.slice(0, writtenOrdered.length) : postedOrdered;
      if (writtenOrdered.join(',') !== expected.join(',')) {
        fail(
          `ordered frames left as [${writtenOrdered.join(',')}], posted [${expected.join(',')}]`
        );
      }
      // Every non-retrying error exactly once (unless the connection ended first).
      if (new Set(writtenEnds).size !== writtenEnds.length)
        fail('an ending error was written twice');
      if (!disposed) {
        for (const id of postedEnds) {
          if (!writtenEnds.includes(id)) fail(`ending error ${id} was never written`);
        }
      }
      // Every result exactly once (unless the queue was disposed first).
      if (new Set(writtenResults).size !== writtenResults.length)
        fail('a result was written twice');
      if (!disposed) {
        for (const id of postedResults) {
          if (!writtenResults.includes(id)) fail(`result ${id} was never written`);
        }
      }
      scheduler.dispose();
    }

    expect(totalDrops).toBeGreaterThan(500);
    expect(totalDetaches).toBeGreaterThan(500);
    expect(totalStallSteps).toBeGreaterThan(10_000);
    expect(failures).toEqual([]);
  }, 60_000);
});

describe('review findings on serve() + outbound scheduler, fixed', () => {
  function makeControlledStream(highWaterMark = 64) {
    const serverInput = new EventEmitter();
    const clientInput = new EventEmitter();
    const drains = new Set<() => void>();
    const chunks: Uint8Array[] = [];
    const frames: WireMessage[] = [];
    let buffered = 0;
    let needsDrain = false;
    let closed = false;

    const serverOutput = {
      write(chunk: string | Uint8Array) {
        if (closed) throw new Error('stream closed');
        const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
        chunks.push(bytes);
        buffered += bytes.byteLength;
        frames.push(decodeWireFrame(bytes));
        if (buffered >= highWaterMark) needsDrain = true;
        return buffered < highWaterMark;
      },
      on(event: 'drain', cb: () => void) {
        if (event === 'drain') drains.add(cb);
        return serverOutput;
      },
    };

    const clientOutput = {
      write(chunk: string | Uint8Array) {
        queueMicrotask(() => serverInput.emit('data', chunk));
        return true;
      },
    };

    return {
      serverInput,
      serverOutput,
      clientInput,
      clientOutput,
      frames,
      drains,
      get buffered() {
        return buffered;
      },
      deliverOne() {
        const chunk = chunks.shift();
        if (!chunk) return false;
        buffered -= chunk.byteLength;
        clientInput.emit('data', chunk);
        if (needsDrain && buffered < highWaterMark) {
          needsDrain = false;
          for (const cb of [...drains]) cb();
        }
        return true;
      },
      deliverAll() {
        for (let pass = 0; pass < 100 && chunks.length > 0; pass += 1) {
          while (chunks.length > 0) {
            const chunk = chunks.shift()!;
            buffered -= chunk.byteLength;
            clientInput.emit('data', chunk);
          }
          if (needsDrain && buffered < highWaterMark) {
            needsDrain = false;
            for (const cb of [...drains]) cb();
          }
        }
      },
      disconnect() {
        closed = true;
        serverInput.emit('close');
      },
    };
  }

  it('stop() disposes the outbound queue: nothing is written after it', async () => {
    const link = makeControlledStream(32);
    const logSource = new LiveLogSource({ generation: 1 });
    const controller: Controller = {
      call: async () => 'ok',
      resolveLive: () => logSource,
      acquireLive: () => ({ ready: async () => logSource, release: async () => {} }),
      liveTopicKind: () => 'liveLog',
    };
    const transport = streamTransport(link.serverInput as never, link.serverOutput);
    const stop = serve(transport, controller);
    const conn = connect(streamTransport(link.clientInput as never, link.clientOutput), {
      callTimeoutMs: 0,
    });

    const attachPromise = conn.attach('log:0', () => {});
    await settleIo();
    link.deliverAll();
    await attachPromise;

    // Fill socket past highWaterMark so subsequent updates queue in scheduler
    logSource.append('1'.repeat(100));
    logSource.append('2'.repeat(100));
    logSource.append('3'.repeat(100));
    const writtenBeforeStop = link.frames.length;

    // Stop serving without closing the underlying transport
    stop();

    // Later drain fires on transport: a stopped serve() MUST NOT write more frames!
    link.deliverAll();
    await settleIo();

    const writtenAfterStop = link.frames.length - writtenBeforeStop;
    conn.dispose();
    expect(writtenAfterStop, 'frames were written by serve() AFTER stop() was called').toBe(0);
  });

  it("detach discards a log topic's queued frames; live state still goes out in order", async () => {
    const link = makeControlledStream(32);
    const logSource = new LiveLogSource({ generation: 1 });
    const stateSource = new LiveStateSource({ count: 0 }, 1);
    const controller: Controller = {
      call: async () => 'ok',
      resolveLive: (t) => (t === 'log:0' ? logSource : stateSource),
      acquireLive: (t) => ({
        ready: async () => (t === 'log:0' ? logSource : stateSource),
        release: async () => {},
      }),
      liveTopicKind: (t) => (t === 'log:0' ? 'liveLog' : 'liveModel'),
    };

    const transport = streamTransport(link.serverInput as never, link.serverOutput);
    const stop = serve(transport, controller, {
      outbound: { maxBytes: 120, minAgeDropBytes: 0, quantumBytes: 64 },
    });
    const conn = connect(streamTransport(link.clientInput as never, link.clientOutput), {
      callTimeoutMs: 0,
    });

    const detachLog = await (async () => {
      const p = conn.attach('log:0', () => {});
      await settleIo();
      link.deliverAll();
      return await p;
    })();
    const detachState = await (async () => {
      const p = conn.attach('state:0', () => {});
      await settleIo();
      link.deliverAll();
      return await p;
    })();

    // Stall link via log:0 first write, then trigger drop -> queues topic-gap(A1) in log:0 lane,
    // and queue non-droppable updates in state:0 lane.
    logSource.append('x'.repeat(100));
    logSource.append('y'.repeat(100));
    logSource.append('z'.repeat(100)); // drops and queues topic-gap for log:0
    stateSource.produce((d) => {
      d.count = 1;
    });
    stateSource.produce((d) => {
      d.count = 2;
    });

    const framesBeforeDetach = link.frames.length;
    // Client detaches both topics BEFORE drain
    detachLog();
    detachState();
    await settleIo();

    // Now drain: frames for already-detached attachments should NOT be written!
    link.deliverAll();
    await settleIo();

    const sentAfterDetach = link.frames.slice(framesBeforeDetach);
    conn.dispose();
    stop();

    // Nothing of the detached log attachment; its live-state updates leave in order, as on main.
    expect(
      sentAfterDetach.filter(
        (m) => (m.kind === 'topic-gap' || m.kind === 'update') && m.topic === 'log:0'
      )
    ).toEqual([]);
    expect(
      sentAfterDetach
        .filter((m) => m.kind === 'update' && m.topic === 'state:0')
        .map((m) => (m as { update: { sequence: number } }).update.sequence)
    ).toEqual([1, 2]);
  });

  it('a long stall produces one gap: the lane stays suppressed while its gap is unsent', () => {
    let now = 0;
    let writable = false;
    const written: WireMessage[] = [];
    const drains = new Set<() => void>();
    const drops: OutboundDropEvent[] = [];
    const scheduler = createOutboundScheduler(
      {
        encode: (m) => encoder.encode(JSON.stringify(m)),
        write(frame) {
          written.push(JSON.parse(decoder.decode(frame)) as WireMessage);
          return writable;
        },
        onDrain(cb) {
          drains.add(cb);
          return () => drains.delete(cb);
        },
      },
      {
        clock: { now: () => now },
        maxBytes: 200,
        maxAgeMs: 3_000,
        minAgeDropBytes: 0,
        suppressMs: 10_000,
        onDrop: (e) => drops.push(e),
      }
    );

    const push = (seq: number) =>
      scheduler.sendDroppable(
        'topic:log:0',
        {
          kind: 'update',
          topic: 'log:0',
          attachId: 'a1',
          update: {
            generation: 1,
            baseSequence: seq - 1,
            sequence: seq,
            timestamp: now,
            delta: { chunk: 'a'.repeat(150) },
          },
        },
        () => ({ kind: 'topic-gap', topic: 'log:0', attachId: 'a1' })
      );

    // Stall on first frame
    push(1);
    // Drop #1 at t=0 -> queues topic-gap #1 (still unsent while stalled!)
    push(2);
    push(3);
    expect(drops).toHaveLength(1);

    // 21 s without a drain: the gap is still unsent, so updates stay suppressed; no second drop.
    now += 10_500;
    push(4);
    push(5);
    now += 10_500;
    push(6);
    push(7);
    expect(drops).toHaveLength(1);

    // The link drains: exactly one gap.
    writable = true;
    for (const cb of drains) cb();
    const gaps = written.filter((m) => m.kind === 'topic-gap');
    scheduler.dispose();

    expect(
      gaps.length,
      'accumulated multiple unsent topic-gap frames on a single stalled link'
    ).toBe(1);
  });

  it('a call result does not overtake live-state updates posted before it', async () => {
    const link = makeControlledStream(32);
    const logSource = new LiveLogSource({ generation: 1 });
    const stateSource = new LiveStateSource({ files: [] as string[] }, 1);
    const controller: Controller = {
      call: async (path) => {
        if (path === 'files.create') {
          // Mutates live state BEFORE returning call result (exact pattern of files.fs.createFile)
          stateSource.produce((d) => {
            d.files.push('new.ts');
          });
          return { ok: true };
        }
        return undefined;
      },
      resolveLive: (t) => (t === 'log:0' ? logSource : stateSource),
      acquireLive: (t) => ({
        ready: async () => (t === 'log:0' ? logSource : stateSource),
        release: async () => {},
      }),
      liveTopicKind: (t) => (t === 'log:0' ? 'liveLog' : 'liveModel'),
    };

    const transport = streamTransport(link.serverInput as never, link.serverOutput);
    const stop = serve(transport, controller, { outbound: { quantumBytes: 64 } });
    const conn = connect(streamTransport(link.clientInput as never, link.clientOutput), {
      callTimeoutMs: 0,
    });

    const p1 = conn.attach('log:0', () => {});
    let appliedFiles: string[] = [];
    const p2 = conn.attach('state:0', (u) => {
      if (Array.isArray(u.delta)) appliedFiles = ['new.ts'];
    });
    await settleIo();
    link.deliverAll();
    await Promise.all([p1, p2]);

    // Back up the link with log output, and also queue an earlier state update on state:0
    logSource.append('x'.repeat(200));
    logSource.append('y'.repeat(200));
    stateSource.produce((d) => {
      d.files.push('prior.ts');
    });

    // Now issue RPC that updates state:0 and returns on control lane
    let filesAtCallResolve: string[] | undefined;
    const callPromise = conn.call('files.create', {}).then(() => {
      filesAtCallResolve = [...appliedFiles];
    });
    await settleIo();

    // Deliver one quantum at a time: control lane can overtake state:0 if state:0 already has frames
    link.deliverAll();
    await callPromise;
    conn.dispose();
    stop();

    // Find order on wire: did result overtake the update posted before it?
    const resultIdx = link.frames.findIndex(
      (f) => f.kind === 'result' && f.ok && (f.value as { ok?: boolean })?.ok === true
    );
    const lastStateUpdateIdx = link.frames.reduce(
      (last, f, i) => (f.kind === 'update' && f.topic === 'state:0' ? i : last),
      -1
    );
    // Log whether call result overtook state update (depends on ring order)
    expect(resultIdx).toBeGreaterThan(-1);
    expect(lastStateUpdateIdx).toBeGreaterThan(-1);
    expect(filesAtCallResolve).toBeDefined();
    // In this ordering: log:0 was active first, state:0 second, control third;
    // if state:0 > 1 quantum (64B), state:0 yields after 1st frame and control overtakes 2nd state update!
    expect(
      resultIdx > lastStateUpdateIdx,
      `call result (idx ${resultIdx}) overtook state update posted before it (idx ${lastStateUpdateIdx})`
    ).toBe(true);
  });

  it('trimLiveLogSnapshot handles UTF-8 boundaries cleanly and exposes mid-escape cut when no newline exists', () => {
    // 1. Multi-byte UTF-8 (4-byte emoji) with no newline
    const emojis = '🚀'.repeat(20); // 80 bytes
    const trimmedEmoji = trimLiveLogSnapshot(
      {
        generation: 1,
        sequence: 3,
        timestamp: 0,
        data: { baseOffset: 10, text: emojis, truncated: false },
      },
      13 // lands in middle of a 4-byte emoji
    );
    expect(trimmedEmoji.data.text).toBe('🚀'.repeat(3)); // 12 bytes, no U+FFFD!
    expect(trimmedEmoji.data.text.includes('\ufffd')).toBe(false);
    expect(trimmedEmoji.data.baseOffset).toBe(10 + 80 - 12);
    expect(trimmedEmoji.data.baseOffset + encoder.encode(trimmedEmoji.data.text).byteLength).toBe(
      90
    );

    // 2. Negative maxBytes edge case
    const neg = trimLiveLogSnapshot(
      {
        generation: 1,
        sequence: 3,
        timestamp: 0,
        data: { baseOffset: 10, text: 'hello', truncated: false },
      },
      -5
    );
    // baseOffset overshoots endOffset (15) if maxBytes < 0!
    expect(neg.data.baseOffset + encoder.encode(neg.data.text).byteLength).toBe(15);
  });

  it('end-to-end ReplicaLog randomized interleavings (1,000 seeds): drops, snapshots, dual-attach, detach/reattach, suppress timeouts, stalls', async () => {
    const failures: string[] = [];
    let totalSizeDrops = 0;
    let totalAgeDrops = 0;
    let totalSecondAttaches = 0;
    let totalDetachReattaches = 0;
    let totalSuppressJumps = 0;

    for (let seed = 1; seed <= 1_000; seed += 1) {
      const rng = makeRng(seed + 90_000);
      let now = 0;
      const link = makeControlledStream(32 + randInt(rng, 128));
      const sources = [new LiveLogSource({ generation: 1 }), new LiveLogSource({ generation: 1 })];
      const topics = ['log:0', 'log:1'];
      const controller: Controller = {
        call: async () => 'pong',
        resolveLive: (t) => sources[topics.indexOf(t)] ?? null,
        acquireLive: (t) => {
          const s = sources[topics.indexOf(t)];
          return s ? { ready: async () => s, release: async () => {} } : null;
        },
        liveTopicKind: (t) => (topics.includes(t) ? 'liveLog' : undefined),
      };

      const transport = streamTransport(link.serverInput as never, link.serverOutput);
      const noop = () => {};
      const logger = {
        debug: noop,
        info: noop,
        error: noop,
        warn(msg: string, meta?: unknown) {
          if (msg === 'Wire outbound backlog dropped' && meta && typeof meta === 'object') {
            if ((meta as { reason?: string }).reason === 'size') totalSizeDrops += 1;
            else totalAgeDrops += 1;
          }
        },
        child() {
          return logger;
        },
      };
      const stop = serve(transport, controller, {
        logger: logger as never,
        outbound: {
          clock: { now: () => now },
          maxBytes: 450,
          maxAgeMs: 250,
          minAgeDropBytes: 100,
          quantumBytes: 180,
          suppressMs: 1_000,
          resyncLogTailBytes: 256,
        },
      });
      const conn = connect(streamTransport(link.clientInput as never, link.clientOutput), {
        callTimeoutMs: 0,
      });

      const makeViewer = (topic: string) =>
        new ReplicaLog({
          topic,
          snapshot: () => conn.snapshot(topic),
          attach: (push: never, opts: never) => conn.attach(topic, push, opts),
        } as never);

      // Two primary viewers + optional second viewer on log:0 (same connection, same topic)
      const viewers: Array<ReplicaLog | null> = [makeViewer('log:0'), makeViewer('log:1'), null];
      const viewerTopics = ['log:0', 'log:1', 'log:0'];
      for (let r = 0; r < 10; r += 1) {
        link.deliverAll();
        await settleIo(2);
      }

      let callsMade = 0;
      let callsSettled = 0;
      for (let step = 0; step < 35; step += 1) {
        const jumpSuppress = rng() < 0.08;
        if (jumpSuppress) {
          now += 1_200;
          totalSuppressJumps += 1;
        } else {
          now += randInt(rng, 200);
        }
        const roll = rng();
        if (roll < 0.5) {
          const idx = randInt(rng, 2);
          const burst = 1 + randInt(rng, 4);
          for (let b = 0; b < burst; b += 1) {
            sources[idx]!.append(`s${seed}:t${step}.${b}:${'a'.repeat(40 + randInt(rng, 220))}\n`);
          }
        } else if (roll < 0.62) {
          link.deliverOne();
        } else if (roll < 0.72) {
          link.deliverAll();
        } else if (roll < 0.79) {
          callsMade += 1;
          void conn.call('ping', undefined).then(
            () => {
              callsSettled += 1;
            },
            () => {
              callsSettled += 1;
            }
          );
        } else if (roll < 0.86) {
          const idx = randInt(rng, 2);
          void conn.snapshot(topics[idx]!).catch(() => {});
        } else if (roll < 0.93) {
          // Toggle second attachment on log:0 on the same connection
          if (viewers[2]) {
            void viewers[2].dispose().catch(() => {});
            viewers[2] = null;
          } else {
            viewers[2] = makeViewer('log:0');
            totalSecondAttaches += 1;
          }
        } else {
          // Detach and reattach a primary viewer (new attachId when no 2nd viewer holds topic)
          const idx = randInt(rng, 2);
          const old = viewers[idx];
          if (old) {
            void old.dispose().catch(() => {});
            viewers[idx] = makeViewer(topics[idx]!);
            totalDetachReattaches += 1;
          }
        }
        await settleMicrotasks(4);
      }

      // Append one final sentinel line to each source AFTER chaos, WITHOUT advancing clock:
      // tests that nothing stays stuck suppressed forever!
      sources[0]!.append(`END-${seed}-0\n`);
      sources[1]!.append(`END-${seed}-1\n`);

      for (let round = 0; round < 60; round += 1) {
        link.deliverAll();
        await settleIo(2);
        const allConverged = await Promise.all(
          viewers.map(async (v, slot) => {
            if (!v) return true;
            const topicIdx = viewerTopics[slot] === 'log:0' ? 0 : 1;
            const serverSnap = sources[topicIdx]!.snapshot().data;
            const serverEnd = serverSnap.baseOffset + encoder.encode(serverSnap.text).byteLength;
            const clientSnap = (await v.snapshot()).data;
            const clientEnd = clientSnap.baseOffset + encoder.encode(clientSnap.text).byteLength;
            return clientEnd === serverEnd && serverSnap.text.endsWith(clientSnap.text);
          })
        ).catch(() => [false]);
        if (link.buffered === 0 && allConverged.every(Boolean)) break;
      }

      // Final consistency assertions on every live viewer
      for (let slot = 0; slot < viewers.length; slot += 1) {
        const v = viewers[slot];
        if (!v) continue;
        const topicIdx = viewerTopics[slot] === 'log:0' ? 0 : 1;
        const serverSnap = sources[topicIdx]!.snapshot().data;
        const serverEnd = serverSnap.baseOffset + encoder.encode(serverSnap.text).byteLength;
        const clientSnap = (await v.snapshot()).data;
        const clientEnd = clientSnap.baseOffset + encoder.encode(clientSnap.text).byteLength;
        if (clientEnd !== serverEnd) {
          failures.push(
            `seed ${seed} slot ${slot} (${viewerTopics[slot]}): clientEnd ${clientEnd} !== serverEnd ${serverEnd} (stuck suppressed or lost tail!)`
          );
        } else if (!serverSnap.text.endsWith(clientSnap.text)) {
          failures.push(
            `seed ${seed} slot ${slot} (${viewerTopics[slot]}): client text (len ${clientSnap.text.length}) is NOT an exact suffix of server text (len ${serverSnap.text.length})`
          );
        } else if (clientSnap.text.length === 0 && serverSnap.text.length > 0) {
          failures.push(
            `seed ${seed} slot ${slot} (${viewerTopics[slot]}): client text empty despite non-empty server text`
          );
        }
      }

      // Every call got exactly one result.
      if (callsSettled !== callsMade) {
        failures.push(`seed ${seed}: ${callsMade - callsSettled} of ${callsMade} calls unanswered`);
      }
      const resultIds = link.frames
        .filter((m) => m.kind === 'result')
        .map((m) => (m as { id: string }).id);
      if (new Set(resultIds).size !== resultIds.length)
        failures.push(`seed ${seed}: a result was sent twice`);

      // Stop with output queued: nothing may be written afterwards, even if the stream drains.
      for (let burst = 0; burst < 4; burst += 1) {
        sources[0]!.append('x'.repeat(100));
        sources[1]!.append('y'.repeat(100));
      }
      stop();
      const framesAtStop = link.frames.length;
      link.deliverAll();
      await settleIo(2);
      if (link.frames.length !== framesAtStop) {
        failures.push(
          `seed ${seed}: ${link.frames.length - framesAtStop} frames written after stop()`
        );
      }
      for (const v of viewers) if (v) void v.dispose().catch(() => {});
      await settleIo(2);
      conn.dispose();
      if (failures.length >= 5) break;
    }

    expect(totalSizeDrops, 'fuzzer must exercise size drops').toBeGreaterThan(100);
    expect(totalAgeDrops, 'fuzzer must exercise age drops').toBeGreaterThan(20);
    expect(totalSecondAttaches, 'fuzzer must exercise dual attachments').toBeGreaterThan(100);
    expect(totalDetachReattaches, 'fuzzer must exercise detach/reattach').toBeGreaterThan(100);
    expect(totalSuppressJumps, 'fuzzer must exercise suppress timeouts').toBeGreaterThan(100);
    expect(failures).toEqual([]);
  }, 60_000);
});
