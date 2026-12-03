import { describe, expect, it } from 'vitest';
import {
  createOutboundScheduler,
  type OutboundDropEvent,
  type OutboundSchedulerOptions,
} from './outbound-scheduler';
import { WireError, type WireMessage, type WireOutbound } from './protocol';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** An outbound stream whose writability the test controls; it records every frame written. */
function fakeOutbound() {
  let writable = true;
  const written: WireMessage[] = [];
  const drains = new Set<() => void>();
  const outbound: WireOutbound = {
    encode: (message) => encoder.encode(JSON.stringify(message)),
    write(frame) {
      written.push(JSON.parse(decoder.decode(frame)) as WireMessage);
      return writable;
    },
    onDrain(cb) {
      drains.add(cb);
      return () => drains.delete(cb);
    },
  };
  return {
    outbound,
    written,
    /** The next write is accepted but reports a full stream. */
    stall() {
      writable = false;
    },
    resume() {
      writable = true;
      for (const cb of drains) cb();
    },
    /** Lets `count` more frames through, then reports a full stream again. */
    allow(count: number) {
      let left = count;
      const write = outbound.write;
      outbound.write = (frame) => {
        written.push(JSON.parse(decoder.decode(frame)) as WireMessage);
        left -= 1;
        return left > 0;
      };
      for (const cb of drains) cb();
      outbound.write = write;
    },
  };
}

function setup(options: Omit<OutboundSchedulerOptions, 'clock' | 'onDrop'> = {}) {
  let now = 0;
  const drops: OutboundDropEvent[] = [];
  const link = fakeOutbound();
  const scheduler = createOutboundScheduler(link.outbound, {
    quantumBytes: 100,
    maxAgeMs: 3_000,
    maxBytes: 10_000,
    suppressMs: 10_000,
    minAgeDropBytes: 0,
    ...options,
    clock: { now: () => now },
    onDrop: (event) => drops.push(event),
  });
  return {
    ...link,
    scheduler,
    drops,
    advance(ms: number) {
      now += ms;
    },
  };
}

function update(topic: string, sequence: number, text = 'x'.repeat(40)): WireMessage {
  return {
    kind: 'update',
    topic,
    attachId: `attach-${topic}`,
    update: {
      generation: 1,
      baseSequence: sequence - 1,
      sequence,
      timestamp: 0,
      delta: { chunk: text },
    },
  };
}

function gap(topic: string) {
  return (): WireMessage => ({ kind: 'topic-gap', topic, attachId: `attach-${topic}` });
}

function label(message: WireMessage): string {
  if (message.kind === 'update') return `${message.topic}#${message.update.sequence}`;
  if (message.kind === 'topic-gap') return `${message.topic}:gap`;
  if (message.kind === 'result') return `result:${message.id}`;
  return message.kind;
}

describe('outbound scheduler', () => {
  it('drops a log update too large for one frame as under backpressure, so its resync is the tail', () => {
    const h = setup();
    const encode = h.outbound.encode;
    h.outbound.encode = (message) => {
      if (message.kind === 'update' && message.update.sequence === 2) {
        throw new WireError('TOO_LARGE', 'Wire message is too large');
      }
      return encode(message);
    };
    h.scheduler.sendDroppable('log:a', update('a', 1), gap('a'));
    expect(() => h.scheduler.sendDroppable('log:a', update('a', 2), gap('a'))).not.toThrow();
    h.scheduler.sendDroppable('log:a', update('a', 3), gap('a'));
    expect(h.written.map(label)).toEqual(['a#1', 'a:gap']);
    expect(h.drops).toMatchObject([{ lane: 'log:a', reason: 'size' }]);
    // The client's resync snapshot is this drop's resync: serve() trims it to the log's tail.
    expect(h.scheduler.resume('log:a')).toBe(true);
  });

  it('writes at once, in order, while the stream takes frames', () => {
    const h = setup();
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    h.scheduler.send({ kind: 'result', id: 'r1', ok: true, value: 1 });
    h.scheduler.sendDroppable('b', update('b', 1), gap('b'));
    h.scheduler.sendDroppable('a', update('a', 2), gap('a'));

    expect(h.written.map(label)).toEqual(['a#1', 'result:r1', 'b#1', 'a#2']);
    expect(h.scheduler.queuedBytes()).toBe(0);
  });

  it('queues once the stream is full and resumes on drain, keeping each lane in order', () => {
    const h = setup();
    h.stall();
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    expect(h.written.map(label)).toEqual(['a#1']);
    h.scheduler.sendDroppable('a', update('a', 2), gap('a'));
    h.scheduler.sendDroppable('a', update('a', 3), gap('a'));
    expect(h.written).toHaveLength(1);
    expect(h.scheduler.queuedBytes()).toBeGreaterThan(0);

    h.resume();
    expect(h.written.map(label)).toEqual(['a#1', 'a#2', 'a#3']);
    expect(h.scheduler.queuedBytes()).toBe(0);
  });

  it('serves a quiet lane after at most one quantum per busy lane', () => {
    const h = setup({ quantumBytes: 300 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    for (let sequence = 1; sequence <= 50; sequence += 1) {
      h.scheduler.sendDroppable('busy-1', update('busy-1', sequence), gap('busy-1'));
      h.scheduler.sendDroppable('busy-2', update('busy-2', sequence), gap('busy-2'));
    }
    h.scheduler.sendDroppable('quiet', update('quiet', 1), gap('quiet'));

    h.resume();
    const order = h.written.map(label);
    const position = order.indexOf('quiet#1');
    const frameBytes = new TextEncoder().encode(JSON.stringify(update('busy-1', 10))).byteLength;
    const perQuantum = Math.ceil(300 / frameBytes);
    // Ahead of it: the frame written before the stall, then one quantum of each busy lane.
    expect(position).toBeGreaterThan(0);
    expect(position).toBeLessThanOrEqual(1 + 2 * perQuantum);
    expect(order).toHaveLength(102);
  });

  it('does not give a lane an extra quantum when the stream fills up while serving it', () => {
    const h = setup({ quantumBytes: 1_000 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    for (let sequence = 1; sequence <= 40; sequence += 1) {
      h.scheduler.sendDroppable('a', update('a', sequence), gap('a'));
      h.scheduler.sendDroppable('b', update('b', sequence), gap('b'));
    }
    // Several short drains in the middle of lane a's turn.
    h.allow(3);
    h.allow(3);
    h.allow(3);
    h.resume();
    const order = h.written.map(label).slice(1);
    const firstB = order.findIndex((entry) => entry.startsWith('b#'));
    const frameBytes = new TextEncoder().encode(JSON.stringify(update('a', 10))).byteLength;
    expect(firstB).toBeLessThanOrEqual(Math.floor(1_000 / frameBytes));
  });

  it('drops a lane whose oldest update is older than the age bound, sends a gap, then waits', () => {
    const h = setup({ maxAgeMs: 3_000 });
    h.stall();
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    h.scheduler.sendDroppable('a', update('a', 2), gap('a'));
    h.advance(3_001);
    h.scheduler.sendDroppable('b', update('b', 1), gap('b'));
    h.scheduler.sendDroppable('a', update('a', 3), gap('a'));

    // a#2 and the new a#3 are dropped; b#1 is fresh and stays.
    expect(h.drops).toEqual([
      expect.objectContaining({ lane: 'a', reason: 'age', frames: 2, oldestAgeMs: 3_001 }),
    ]);
    // Suppressed until the client asks for the snapshot.
    h.scheduler.sendDroppable('a', update('a', 4), gap('a'));
    h.resume();
    expect(h.written.map(label)).toEqual(['a#1', 'a:gap', 'b#1']);

    h.scheduler.resume('a');
    h.scheduler.sendDroppable('a', update('a', 5), gap('a'));
    expect(h.written.map(label)).toEqual(['a#1', 'a:gap', 'b#1', 'a#5']);
  });

  it('checks age again when a lane is served, instead of sending stale output', () => {
    const h = setup({ maxAgeMs: 3_000, quantumBytes: 100 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    h.scheduler.sendDroppable('a', update('a', 2), gap('a'));
    h.advance(5_000);
    h.resume();
    expect(h.written.map(label)).toEqual(['result:first', 'a:gap']);
    expect(h.drops).toEqual([expect.objectContaining({ lane: 'a', reason: 'age', frames: 2 })]);
  });

  it('does not age-drop a small backlog: it drains in its turn', () => {
    const h = setup({ maxAgeMs: 1_000, minAgeDropBytes: 1_000 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    h.scheduler.sendDroppable('quiet', update('quiet', 1), gap('quiet'));
    h.advance(5_000);
    h.scheduler.sendDroppable('quiet', update('quiet', 2), gap('quiet'));
    h.resume();
    expect(h.drops).toEqual([]);
    expect(h.written.map(label)).toEqual(['result:first', 'quiet#1', 'quiet#2']);
  });

  it('drops a lane that would exceed the size bound and keeps memory under it', () => {
    const frameBytes = new TextEncoder().encode(JSON.stringify(update('a', 1))).byteLength;
    const h = setup({ maxBytes: frameBytes * 5 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    for (let sequence = 1; sequence <= 5; sequence += 1) {
      h.scheduler.sendDroppable('a', update('a', sequence), gap('a'));
    }
    expect(h.drops).toEqual([]);
    expect(h.scheduler.queuedBytes()).toBe(frameBytes * 5);
    h.scheduler.sendDroppable('a', update('a', 6), gap('a'));
    expect(h.drops).toEqual([expect.objectContaining({ lane: 'a', reason: 'size', frames: 6 })]);
    expect(h.scheduler.queuedBytes()).toBeLessThan(frameBytes);
    for (let sequence = 7; sequence <= 100; sequence += 1) {
      h.scheduler.sendDroppable('a', update('a', sequence), gap('a'));
    }
    // Suppressed after the drop: only the gap frame stays queued.
    expect(h.scheduler.queuedBytes()).toBeLessThan(frameBytes);
  });

  it('never drops frames sent as non-droppable, and keeps them in lane order around the gap', () => {
    const h = setup({ maxAgeMs: 1_000 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    h.scheduler.send({ kind: 'result', id: 'snapshot', ok: true, value: {} }, 'a');
    h.scheduler.sendDroppable('a', update('a', 2), gap('a'));
    h.advance(2_000);
    h.scheduler.sendDroppable('a', update('a', 3), gap('a'));
    h.resume();
    expect(h.written.map(label)).toEqual(['result:first', 'result:snapshot', 'a:gap']);
  });

  it('stops suppressing after the suppression window even if the client never asks', () => {
    const h = setup({ maxAgeMs: 1_000, suppressMs: 10_000 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    h.advance(1_500);
    h.scheduler.sendDroppable('a', update('a', 2), gap('a'));
    h.resume();
    h.advance(5_000);
    h.scheduler.sendDroppable('a', update('a', 3), gap('a'));
    h.advance(5_001);
    h.scheduler.sendDroppable('a', update('a', 4), gap('a'));
    expect(h.written.map(label)).toEqual(['result:first', 'a:gap', 'a#4']);
  });

  it('discards a detached lane', () => {
    const h = setup();
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    h.scheduler.sendDroppable('b', update('b', 1), gap('b'));
    h.scheduler.discard('a');
    h.resume();
    expect(h.written.map(label)).toEqual(['result:first', 'b#1']);
    expect(h.scheduler.queuedBytes()).toBe(0);
  });

  it('stops writing once disposed', () => {
    const h = setup();
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    h.scheduler.dispose();
    h.resume();
    h.scheduler.send({ kind: 'result', id: 'late', ok: true, value: undefined });
    expect(h.written.map(label)).toEqual(['result:first']);
  });

  it("detach discards the attachment's queued updates, gap and errors but keeps an owed result", () => {
    const h = setup({ maxBytes: 200 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    h.scheduler.sendDroppable('a', update('a', 1), gap('a'));
    h.scheduler.send({ kind: 'result', id: 'snapshot', ok: true, value: {} }, 'a');
    h.scheduler.send(
      {
        kind: 'topic-error',
        topic: 'a',
        attachId: 'attach-a',
        error: { code: 'HANDLER_ERROR', message: 'x' },
        retrying: true,
      },
      'a'
    );
    for (let sequence = 2; sequence <= 8; sequence += 1) {
      h.scheduler.sendDroppable('a', update('a', sequence), gap('a'));
    }
    expect(h.drops).toHaveLength(1);
    h.scheduler.discard('a');
    h.resume();
    expect(h.written.map(label)).toEqual(['result:first', 'result:snapshot']);
    expect(h.scheduler.queuedBytes()).toBe(0);
  });

  it('keeps non-log frames in post order behind each other while log lanes are overtaken', () => {
    const h = setup({ quantumBytes: 100 });
    h.stall();
    h.scheduler.send({ kind: 'result', id: 'first', ok: true, value: undefined });
    for (let sequence = 1; sequence <= 5; sequence += 1) {
      h.scheduler.sendDroppable('busy', update('busy', sequence), gap('busy'));
    }
    h.scheduler.send({
      kind: 'update',
      topic: 'records',
      update: { generation: 1, baseSequence: 0, sequence: 1, timestamp: 0, delta: [] },
    });
    h.scheduler.send({ kind: 'result', id: 'create', ok: true, value: undefined });
    h.resume();
    const order = h.written.map((message) =>
      message.kind === 'update' && message.topic === 'records' ? 'records#1' : label(message)
    );
    // The result never passes the state update posted before it; log output may be passed.
    expect(order.indexOf('records#1')).toBeLessThan(order.indexOf('result:create'));
    expect(order.indexOf('result:create')).toBeLessThan(order.indexOf('busy#5'));
  });

  it('stops writing when the stream throws, until the connection is disposed', () => {
    const h = setup();
    const write = h.outbound.write;
    h.outbound.write = () => {
      throw new Error('EPIPE');
    };
    h.scheduler.send({ kind: 'result', id: 'lost', ok: true, value: undefined });
    h.outbound.write = write;
    h.scheduler.send({ kind: 'result', id: 'queued', ok: true, value: undefined });
    expect(h.written).toEqual([]);
    expect(h.scheduler.queuedBytes()).toBeGreaterThan(0);
    h.scheduler.dispose();
    expect(h.scheduler.queuedBytes()).toBe(0);
  });
});
