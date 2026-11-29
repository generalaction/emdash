import type { Unsubscribe } from '@emdash/shared';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import type { WireMessage, WireOutbound } from './protocol';

/**
 * Per-connection outbound queue for `serve()` over a byte stream (#3497).
 *
 * While the stream takes frames, they are written at once, in order, exactly as `post` would.
 * Once it reports backpressure, frames are encoded immediately (only bytes are kept, never a
 * message or update object) and queued in lanes: one per topic, one per blob channel, one for
 * everything else. On drain, lanes are served by deficit round robin, so a quiet topic's frame
 * waits behind at most one quantum per busy lane instead of behind every queued byte.
 *
 * Droppable frames (live log updates) are bounded per lane by age and size. Past either limit the
 * lane's queued updates are dropped and replaced by a gap frame, after which the lane discards
 * updates until the client asks for that topic's snapshot (`resume`) or `suppressMs` passes.
 * The client resyncs from the snapshot, which covers everything dropped or discarded.
 */
export type OutboundSchedulerOptions = {
  clock?: Pick<Clock, 'now'>;
  /** Bytes a lane may send per round. */
  quantumBytes?: number;
  /** A lane whose oldest queued update is older than this drops its updates. */
  maxAgeMs?: number;
  /**
   * The age bound applies only to lanes holding more than this in queued updates. A small backlog
   * drains in a few rounds; dropping it would cost a resync and save nothing, and when the whole
   * stream stalls every lane ages together, including quiet ones.
   */
  minAgeDropBytes?: number;
  /** A lane holding more than this in queued updates drops them. */
  maxBytes?: number;
  /** How long a lane discards updates after a drop, at most, while waiting for the client. */
  suppressMs?: number;
  onDrop?: (event: OutboundDropEvent) => void;
};

export type OutboundDropEvent = {
  lane: string;
  reason: 'age' | 'size';
  frames: number;
  bytes: number;
  oldestAgeMs: number;
};

export type OutboundScheduler = {
  /** Writes or queues a frame that is never dropped. Throws if the message cannot be encoded. */
  send(lane: string, message: WireMessage): void;
  /**
   * Writes or queues a frame that may be dropped under the lane's bound. `gap` builds the frame
   * that replaces dropped ones; it is called at drop time, so it sees the current attachment.
   */
  sendDroppable(lane: string, message: WireMessage, gap: () => WireMessage): void;
  /**
   * The client is fetching this lane's snapshot: updates from now on are needed again. True when
   * the lane dropped output since its last snapshot, i.e. this snapshot is that drop's resync.
   */
  resume(lane: string): boolean;
  /** Discards a lane's queued droppable frames and any suppression (the topic was detached). */
  discard(lane: string): void;
  /** Bytes currently queued across all lanes. */
  queuedBytes(): number;
  dispose(): void;
};

export const OUTBOUND_QUANTUM_BYTES = 16 * 1024;
export const OUTBOUND_MAX_AGE_MS = 3_000;
export const OUTBOUND_MIN_AGE_DROP_BYTES = 64 * 1024;
export const OUTBOUND_MAX_BYTES = 4 * 1024 * 1024;
export const OUTBOUND_SUPPRESS_MS = 10_000;

type QueuedFrame = {
  bytes: Uint8Array;
  droppable: boolean;
  queuedAt: number;
};

/** Takes the place of a frame once it is written, so its bytes are not kept alive. */
const SENT: QueuedFrame = { bytes: new Uint8Array(0), droppable: false, queuedAt: 0 };

type Lane = {
  key: string;
  frames: QueuedFrame[];
  head: number;
  bytes: number;
  droppableBytes: number;
  droppableFrames: number;
  deficit: number;
  active: boolean;
  gap: (() => WireMessage) | undefined;
  suppressUntil: number | undefined;
  /** Output was dropped and no snapshot of this lane has been requested since. */
  awaitingResync: boolean;
};

export function createOutboundScheduler(
  outbound: WireOutbound,
  options: OutboundSchedulerOptions = {}
): OutboundScheduler {
  const clock = options.clock ?? systemClock;
  const quantum = Math.max(1, options.quantumBytes ?? OUTBOUND_QUANTUM_BYTES);
  const maxAgeMs = options.maxAgeMs ?? OUTBOUND_MAX_AGE_MS;
  const minAgeDropBytes = options.minAgeDropBytes ?? OUTBOUND_MIN_AGE_DROP_BYTES;
  const maxBytes = options.maxBytes ?? OUTBOUND_MAX_BYTES;
  const suppressMs = options.suppressMs ?? OUTBOUND_SUPPRESS_MS;
  const lanes = new Map<string, Lane>();
  /** Lanes with queued frames, served in this order. */
  const ring: Lane[] = [];
  let next = 0;
  let queuedFrames = 0;
  let queuedBytes = 0;
  let blocked = false;
  let pumping = false;
  /** The lane being served when the stream filled up: it resumes without a new quantum. */
  let inService: Lane | undefined;
  let disposed = false;

  const unsubscribeDrain: Unsubscribe = outbound.onDrain(() => {
    if (disposed) return;
    blocked = false;
    pump();
  });

  function laneFor(key: string): Lane {
    let lane = lanes.get(key);
    if (!lane) {
      lane = {
        key,
        frames: [],
        head: 0,
        bytes: 0,
        droppableBytes: 0,
        droppableFrames: 0,
        deficit: 0,
        active: false,
        gap: undefined,
        suppressUntil: undefined,
        awaitingResync: false,
      };
      lanes.set(key, lane);
    }
    return lane;
  }

  function forgetIfIdle(lane: Lane): void {
    if (lane.active || lane.frames.length > lane.head || lane.suppressUntil !== undefined) return;
    if (lane.awaitingResync) return;
    lanes.delete(lane.key);
  }

  function write(bytes: Uint8Array): void {
    let accepted: boolean;
    try {
      accepted = outbound.write(bytes);
    } catch {
      // Disconnected: stop writing. serve() disposes the scheduler on disconnect.
      accepted = false;
    }
    if (!accepted) blocked = true;
  }

  function enqueue(lane: Lane, bytes: Uint8Array, droppable: boolean, now: number): void {
    lane.frames.push({ bytes, droppable, queuedAt: now });
    lane.bytes += bytes.byteLength;
    queuedFrames += 1;
    queuedBytes += bytes.byteLength;
    if (droppable) {
      lane.droppableBytes += bytes.byteLength;
      lane.droppableFrames += 1;
    }
    if (!lane.active) {
      lane.active = true;
      ring.push(lane);
    }
  }

  function oldestDroppableAt(lane: Lane): number | undefined {
    if (lane.droppableFrames === 0) return undefined;
    for (let index = lane.head; index < lane.frames.length; index += 1) {
      const frame = lane.frames[index]!;
      if (frame.droppable) return frame.queuedAt;
    }
    return undefined;
  }

  function removeDroppable(lane: Lane): { frames: number; bytes: number } {
    const kept: QueuedFrame[] = [];
    let frames = 0;
    let bytes = 0;
    for (let index = lane.head; index < lane.frames.length; index += 1) {
      const frame = lane.frames[index]!;
      if (frame.droppable) {
        frames += 1;
        bytes += frame.bytes.byteLength;
      } else {
        kept.push(frame);
      }
    }
    lane.frames = kept;
    lane.head = 0;
    lane.bytes -= bytes;
    lane.droppableBytes = 0;
    lane.droppableFrames = 0;
    queuedFrames -= frames;
    queuedBytes -= bytes;
    return { frames, bytes };
  }

  /** Drops the lane's queued updates, queues one gap frame and starts suppression. */
  function drop(lane: Lane, reason: 'age' | 'size', now: number, extra = 0): void {
    const oldest = oldestDroppableAt(lane) ?? now;
    const removed = removeDroppable(lane);
    lane.suppressUntil = now + suppressMs;
    lane.awaitingResync = true;
    const gap = lane.gap?.();
    if (gap) enqueue(lane, outbound.encode(gap), false, now);
    options.onDrop?.({
      lane: lane.key,
      reason,
      frames: removed.frames + (extra > 0 ? 1 : 0),
      bytes: removed.bytes + extra,
      oldestAgeMs: now - oldest,
    });
  }

  function suppressing(lane: Lane, now: number): boolean {
    if (lane.suppressUntil === undefined) return false;
    if (now < lane.suppressUntil) return true;
    lane.suppressUntil = undefined;
    return false;
  }

  function pump(): void {
    if (pumping || disposed) return;
    pumping = true;
    try {
      while (!blocked && ring.length > 0) {
        if (next >= ring.length) next = 0;
        const lane = ring[next]!;
        if (lane !== inService) lane.deficit += quantum;
        inService = lane;
        const now = clock.now();
        while (!blocked && lane.head < lane.frames.length) {
          const frame = lane.frames[lane.head]!;
          if (
            frame.droppable &&
            now - frame.queuedAt > maxAgeMs &&
            lane.droppableBytes > minAgeDropBytes
          ) {
            drop(lane, 'age', now);
            continue;
          }
          if (frame.bytes.byteLength > lane.deficit) break;
          lane.deficit -= frame.bytes.byteLength;
          lane.frames[lane.head] = SENT;
          lane.head += 1;
          lane.bytes -= frame.bytes.byteLength;
          queuedFrames -= 1;
          queuedBytes -= frame.bytes.byteLength;
          if (frame.droppable) {
            lane.droppableBytes -= frame.bytes.byteLength;
            lane.droppableFrames -= 1;
          }
          write(frame.bytes);
        }
        if (blocked && lane.head < lane.frames.length) break;
        inService = undefined;
        if (lane.head >= lane.frames.length) {
          lane.frames = [];
          lane.head = 0;
          lane.deficit = 0;
          lane.active = false;
          ring.splice(next, 1);
          forgetIfIdle(lane);
        } else {
          if (lane.head > 64 && lane.head * 2 > lane.frames.length) {
            lane.frames = lane.frames.slice(lane.head);
            lane.head = 0;
          }
          next += 1;
        }
      }
    } finally {
      pumping = false;
    }
  }

  return {
    send(key, message) {
      if (disposed) return;
      const bytes = outbound.encode(message);
      if (!blocked && queuedFrames === 0) {
        write(bytes);
        return;
      }
      enqueue(laneFor(key), bytes, false, clock.now());
      pump();
    },
    sendDroppable(key, message, gap) {
      if (disposed) return;
      const now = clock.now();
      const existing = lanes.get(key);
      if (existing && suppressing(existing, now)) return;
      const bytes = outbound.encode(message);
      if (!blocked && queuedFrames === 0) {
        write(bytes);
        return;
      }
      const lane = laneFor(key);
      lane.gap = gap;
      const oldest = oldestDroppableAt(lane);
      if (
        oldest !== undefined &&
        now - oldest > maxAgeMs &&
        lane.droppableBytes + bytes.byteLength > minAgeDropBytes
      ) {
        drop(lane, 'age', now, bytes.byteLength);
      } else if (lane.droppableBytes + bytes.byteLength > maxBytes) {
        drop(lane, 'size', now, bytes.byteLength);
      } else {
        enqueue(lane, bytes, true, now);
      }
      pump();
    },
    resume(key) {
      const lane = lanes.get(key);
      if (!lane) return false;
      const resync = lane.awaitingResync;
      lane.suppressUntil = undefined;
      lane.awaitingResync = false;
      forgetIfIdle(lane);
      return resync;
    },
    discard(key) {
      const lane = lanes.get(key);
      if (!lane) return;
      removeDroppable(lane);
      lane.suppressUntil = undefined;
      lane.awaitingResync = false;
      lane.gap = undefined;
      if (lane.head >= lane.frames.length && lane.active) {
        lane.active = false;
        lane.deficit = 0;
        if (inService === lane) inService = undefined;
        const index = ring.indexOf(lane);
        if (index >= 0) {
          ring.splice(index, 1);
          if (index < next) next -= 1;
        }
      }
      forgetIfIdle(lane);
    },
    queuedBytes: () => queuedBytes,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeDrain();
      lanes.clear();
      ring.length = 0;
      queuedFrames = 0;
      queuedBytes = 0;
    },
  };
}
