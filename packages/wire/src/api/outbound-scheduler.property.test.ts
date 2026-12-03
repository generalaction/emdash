import fc from 'fast-check';
import { describe, it } from 'vitest';
import { createOutboundScheduler, type OutboundDropEvent } from './outbound-scheduler';
import type { WireMessage, WireOutbound } from './protocol';

/**
 * Laws of serve()'s outbound queue (`createOutboundScheduler`), model-based over every sequence of
 * posts (ordered frames; per log lane: droppable updates, results, retrying and terminal errors,
 * gap frames), stream stalls and partial drains, clock steps, snapshot requests (`resume`) and
 * detaches (`discard`):
 *
 * 1. Order: ordered-lane frames are written in post order; each log lane's frames in its post order.
 * 2. Nothing invented, nothing duplicated: every written frame was posted, to the same lane as the
 *    same kind; an unstamped gap frame is written only for a lane whose drop is not yet signalled.
 * 3. Owed frames are delivered: once the stream drains, every ordered frame, every result and every
 *    non-retrying topic-error was written exactly once, and nothing stays queued.
 * 4. Bounded: a log lane never holds more than `maxBytes` of queued updates.
 * 5. Only real backlogs age out: an age drop removes more than `minAgeDropBytes`.
 * 6. A drop is signalled: after a lane drops updates, a gap frame of that lane is written before any
 *    later update of it (unless the attachment is discarded first).
 * 7. Resync accounting: `resume(lane)` returns true exactly when the lane dropped output since its
 *    last `resume` or `discard`, so serve() answers that snapshot with the bounded tail.
 *
 * Not covered: `serve()` around the queue (its lane routing, gap stamping and snapshot trimming)
 * and fairness between lanes. A quantum large enough to serve one lane to exhaustion passes.
 *
 * Guards:
 * - 082f26b41c bound and fairly schedule output queued for a slow stream (unbounded backlog; the
 *   size bound only: fairness between lanes is not a law here)
 * - ea1d0d639d deliver a non-retrying topic-error on a backed-up log (it was discarded)
 * - 69e0765d95 age-drop only real backlogs (quiet lanes were dropped when the stream stalled)
 * - 4469217f1c resync a dropped log from a bounded tail (resume reports the drop)
 */

const OPTIONS = {
  quantumBytes: 600,
  maxAgeMs: 100,
  minAgeDropBytes: 1_500,
  maxBytes: 6_000,
  suppressMs: 200,
};
const LANES = ['log:a', 'log:b'] as const;
type LaneKey = (typeof LANES)[number];

/** The wire kind each posted record is sent as. */
const KIND_OF: Record<string, string> = {
  ordered: 'result',
  update: 'update',
  result: 'result',
  error: 'topic-error',
  retrying: 'topic-error',
  gap: 'topic-gap',
};

type Posted = { index: number; lane: LaneKey | undefined; kind: string; owed: boolean };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class World {
  now = 0;
  writable = true;
  /** Frames the stream accepts before it reports full again (when not writable). */
  budget = 0;
  readonly drains = new Set<() => void>();
  readonly posted: Posted[] = [];
  readonly written: Array<{ index?: number; lane?: string; kind: string }> = [];
  readonly drops: OutboundDropEvent[] = [];
  readonly needGap = new Set<string>();
  /** Lanes whose drop still owes the client a gap frame (one gap answers any number of drops). */
  readonly gapsOwed = new Set<string>();
  readonly droppedSinceResume = new Set<string>();
  readonly lastWritten = new Map<string, number>();
  readonly writtenIndexes = new Set<number>();
  violation: unknown;
  readonly outbound: WireOutbound = {
    encode: (message) => encoder.encode(JSON.stringify(message)),
    write: (frame) => {
      // The scheduler swallows write errors (a failed stream), so violations are kept and
      // rethrown by check().
      try {
        this.onWrite(JSON.parse(decoder.decode(frame)) as WireMessage & Record<string, unknown>);
      } catch (error) {
        this.violation ??= error;
      }
      if (this.writable) return true;
      this.budget -= 1;
      return this.budget > 0;
    },
    onDrain: (cb) => {
      this.drains.add(cb);
      return () => this.drains.delete(cb);
    },
  };
  readonly scheduler = createOutboundScheduler(this.outbound, {
    ...OPTIONS,
    clock: { now: () => this.now },
    onDrop: (event) => {
      this.drops.push(event);
      if (event.reason === 'age' && event.bytes <= OPTIONS.minAgeDropBytes) {
        this.violation ??= new Error(`age drop of a ${event.bytes}-byte backlog in ${event.lane}`);
      }
      this.needGap.add(event.lane);
      this.gapsOwed.add(event.lane);
      this.droppedSinceResume.add(event.lane);
    },
  });

  private onWrite(message: Record<string, unknown>): void {
    const index = message['i'] as number | undefined;
    const lane = message['lane'] as string | undefined;
    const kind = message['kind'] as string;
    if (index === undefined) {
      // A gap built by the scheduler for a drop.
      if (kind !== 'topic-gap' || typeof message['topic'] !== 'string') {
        throw new Error(`invented frame ${JSON.stringify(message)}`);
      }
      // ...and only for a lane that dropped output it has not yet signalled.
      if (!this.gapsOwed.has(message['topic'])) {
        throw new Error(`gap for ${message['topic']}, which dropped nothing unsignalled`);
      }
      this.gapsOwed.delete(message['topic']);
      this.needGap.delete(message['topic']);
      this.written.push({ kind, lane: message['topic'] });
      return;
    }
    // An indexed frame must be one that was posted, to the same lane, as the same kind.
    const posted = this.posted[index];
    if (!posted || posted.lane !== lane || KIND_OF[posted.kind] !== kind) {
      throw new Error(`invented frame ${index} (${kind} on ${lane ?? 'ordered'})`);
    }
    if (this.writtenIndexes.has(index)) throw new Error(`frame ${index} written twice`);
    this.writtenIndexes.add(index);
    const key = lane ?? 'ordered';
    const previous = this.lastWritten.get(key) ?? -1;
    if (index < previous) throw new Error(`${key}: frame ${index} written after ${previous}`);
    this.lastWritten.set(key, index);
    if (lane && kind === 'update' && this.needGap.has(lane)) {
      throw new Error(`${lane}: update ${index} written after a drop with no gap before it`);
    }
    if (lane && kind === 'topic-gap') this.needGap.delete(lane);
    this.written.push({ index, lane, kind });
  }

  post(lane: LaneKey | undefined, kind: string, size: number): void {
    const index = this.posted.length;
    const base = { i: index, lane, pad: 'x'.repeat(size) };
    if (lane === undefined) {
      this.posted.push({ index, lane, kind: 'ordered', owed: true });
      this.scheduler.send({ kind: 'result', id: String(index), ok: true, value: null, ...base });
      return;
    }
    let message: WireMessage;
    let owed = false;
    switch (kind) {
      case 'update':
        message = { kind: 'update', topic: lane, update: base as never, ...base } as WireMessage;
        this.posted.push({ index, lane, kind, owed });
        this.scheduler.sendDroppable(lane, message, () => ({ kind: 'topic-gap', topic: lane }));
        return;
      case 'result':
        owed = true;
        message = { kind: 'result', id: String(index), ok: true, value: null, ...base };
        break;
      case 'error':
        owed = true;
        message = {
          kind: 'topic-error',
          topic: lane,
          error: { code: 'HANDLER_ERROR', message: 'x' },
          retrying: false,
          ...base,
        } as WireMessage;
        break;
      case 'retrying':
        message = {
          kind: 'topic-error',
          topic: lane,
          error: { code: 'HANDLER_ERROR', message: 'x' },
          retrying: true,
          ...base,
        } as WireMessage;
        break;
      default:
        message = { kind: 'topic-gap', topic: lane, ...base } as WireMessage;
    }
    this.posted.push({ index, lane, kind, owed });
    this.scheduler.send(message, lane);
  }

  check(): void {
    if (this.violation) throw this.violation;
    for (const lane of LANES) {
      const bytes = this.scheduler.queuedBytes(lane);
      if (bytes > OPTIONS.maxBytes) throw new Error(`${lane} holds ${bytes} bytes of updates`);
    }
  }

  drainAll(): void {
    this.writable = true;
    for (let round = 0; round < 50 && this.scheduler.queuedBytes() > 0; round += 1) {
      for (const cb of [...this.drains]) cb();
    }
  }
}

type Cmd = fc.Command<Record<string, never>, World>;
const cmd = (name: string, run: (world: World) => void): Cmd => ({
  check: () => true,
  run(_model, world) {
    run(world);
    world.check();
  },
  toString: () => name,
});

const lane = fc.constantFrom<LaneKey>(...LANES);
const size = fc.constantFrom(20, 300, 1_200, 2_500);
const commands = [
  fc.tuple(size).map(([bytes]) => cmd(`ordered(${bytes})`, (w) => w.post(undefined, '', bytes))),
  fc
    .tuple(lane, size)
    .map(([key, bytes]) => cmd(`update(${key},${bytes})`, (w) => w.post(key, 'update', bytes))),
  fc
    .tuple(lane, size)
    .map(([key, bytes]) => cmd(`update(${key},${bytes})`, (w) => w.post(key, 'update', bytes))),
  fc
    .tuple(lane, fc.constantFrom('result', 'error', 'retrying', 'gap'))
    .map(([key, kind]) => cmd(`${kind}(${key})`, (w) => w.post(key, kind, 20))),
  fc.constant(cmd('stall', (w) => ((w.writable = false), (w.budget = 1)))),
  fc.integer({ min: 1, max: 4 }).map((count) =>
    cmd(`drain(${count})`, (w) => {
      w.writable = false;
      w.budget = count;
      for (const cb of [...w.drains]) cb();
    })
  ),
  fc.constantFrom(30, 150).map((ms) => cmd(`tick(${ms})`, (w) => (w.now += ms))),
  lane.map((key) =>
    cmd(`resume(${key})`, (w) => {
      const reported = w.scheduler.resume(key);
      const expected = w.droppedSinceResume.delete(key);
      if (reported !== expected) {
        throw new Error(`resume(${key}) reported ${reported}, but a drop happened: ${expected}`);
      }
    })
  ),
  lane.map((key) =>
    cmd(`discard(${key})`, (w) => {
      w.scheduler.discard(key);
      w.needGap.delete(key);
      w.gapsOwed.delete(key);
      w.droppedSinceResume.delete(key);
    })
  ),
];

describe('outbound scheduler laws (model-based)', () => {
  it('keeps order, delivers what is owed, stays bounded, and signals every drop', () => {
    fc.assert(
      fc.property(fc.commands(commands, { maxCommands: 40, size: 'large' }), (cmds) => {
        const world = new World();
        fc.modelRun(() => ({ model: {}, real: world }), cmds);
        world.drainAll();
        world.check();
        if (world.scheduler.queuedBytes() !== 0) {
          throw new Error(`${world.scheduler.queuedBytes()} bytes still queued after draining`);
        }
        for (const posted of world.posted) {
          if (posted.owed && !world.writtenIndexes.has(posted.index)) {
            throw new Error(`owed ${posted.kind} ${posted.index} (${posted.lane}) never written`);
          }
        }
        world.scheduler.dispose();
      })
    );
  });
});
