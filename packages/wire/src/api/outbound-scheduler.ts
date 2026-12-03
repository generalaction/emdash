import type { Unsubscribe } from '@emdash/shared';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { isWireError, type WireMessage, type WireOutbound } from './protocol';

/**
 * Per-connection outbound queue for `serve()` over a byte stream (#3497).
 *
 * While the stream takes frames, they are written at once, in order, exactly as `post` would.
 * Once it reports backpressure, frames are encoded immediately (only bytes are kept, never a
 * message or update object) and queued in one of two kinds of lane:
 *
 * - **The ordered lane** holds everything that is not live-log output: call results, live state,
 *   jobs, events, blobs. It is a plain FIFO, so these frames leave in exactly the order they were
 *   posted, as on a stream without this queue.
 * - **One lane per live-log topic** (terminal and agent output) holds that topic's updates, its
 *   gap and error frames, and the results of its attach and snapshot requests, in post order.
 *
 * On drain, the ordered lane and the log lanes are served by deficit round robin, so a quiet
 * session's output and every result wait behind at most one quantum per busy log, not behind
 * every queued byte. Only log output may be overtaken.
 *
 * A log lane's queued updates are bounded by age and size. Past either limit they are dropped and
 * replaced by one gap frame, after which the lane discards updates until the client asks for that
 * topic's snapshot (`resume`), or until the gap has been written and `suppressMs` has passed. The
 * client resyncs from the snapshot, which covers everything dropped or discarded.
 */
export type OutboundSchedulerOptions = {
  clock?: Pick<Clock, 'now'>;
  /** Bytes a lane may send per round. */
  quantumBytes?: number;
  /** A log lane whose oldest queued update is older than this drops its updates. */
  maxAgeMs?: number;
  /**
   * The age bound applies only to log lanes holding more than this in queued updates. A small
   * backlog drains in a few rounds; dropping it would cost a resync and save nothing, and when the
   * whole stream stalls every lane ages together, including quiet ones.
   */
  minAgeDropBytes?: number;
  /** A log lane holding more than this in queued updates drops them. */
  maxBytes?: number;
  /** How long a log lane discards updates after a drop, once its gap is written, at most. */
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
  /**
   * Writes or queues a frame. Without `logLane` it goes in the ordered lane. With it, it goes in
   * that log topic's lane: a `topic-gap` or retrying `topic-error` belongs to the current
   * attachment (and is discarded with it); a `result` or a non-retrying `topic-error` is owed to
   * the client and is never dropped or discarded.
   * Throws if the message cannot be encoded.
   */
  send(message: WireMessage, logLane?: string): void;
  /**
   * Writes or queues a log update that may be dropped under the lane's bound. `gap` builds the
   * frame that replaces dropped ones; it is called at drop time, so it sees the current attachment.
   */
  sendDroppable(logLane: string, message: WireMessage, gap: () => WireMessage): void;
  /**
   * The client is fetching this lane's snapshot: updates from now on are needed again. True when
   * the lane dropped output since its last snapshot, i.e. this snapshot is that drop's resync.
   */
  resume(logLane: string): boolean;
  /**
   * The lane's attachment ended: discard its queued updates, gap and error frames and any
   * suppression. Queued attach and snapshot results are kept.
   */
  discard(logLane: string): void;
  /** Bytes queued across all lanes; with a log lane, that lane's queued updates (the bounded part). */
  queuedBytes(logLane?: string): number;
  /** Drops everything queued and stops writing for good. */
  dispose(): void;
};

export const OUTBOUND_QUANTUM_BYTES = 16 * 1024;
export const OUTBOUND_MAX_AGE_MS = 3_000;
export const OUTBOUND_MIN_AGE_DROP_BYTES = 64 * 1024;
export const OUTBOUND_MAX_BYTES = 4 * 1024 * 1024;
export const OUTBOUND_SUPPRESS_MS = 10_000;

/** The key of the ordered lane; log lanes use their own keys. */
const ORDERED = '\u0000ordered';

/**
 * - `update`: a log update, droppable.
 * - `scoped`: a log topic's gap or error frame, discarded with its attachment.
 * - `gap`: the gap frame of a drop; scoped, and suppresses the lane until written.
 * - `kept`: a result, a non-retrying error, or any frame of the ordered lane; never dropped or
 *   discarded.
 */
type FrameKind = 'update' | 'scoped' | 'gap' | 'kept';

type QueuedFrame = {
  bytes: Uint8Array;
  kind: FrameKind;
  queuedAt: number;
};

/** Takes the place of a frame once it is written, so its bytes are not kept alive. */
const SENT: QueuedFrame = { bytes: new Uint8Array(0), kind: 'kept', queuedAt: 0 };

type Lane = {
  key: string;
  frames: QueuedFrame[];
  head: number;
  bytes: number;
  updateBytes: number;
  updateFrames: number;
  deficit: number;
  active: boolean;
  gap: (() => WireMessage) | undefined;
  /** A drop's gap frame is queued and not yet written. */
  gapQueued: boolean;
  /** After the drop's gap is written, updates are discarded until then (or `resume`). */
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
        updateBytes: 0,
        updateFrames: 0,
        deficit: 0,
        active: false,
        gap: undefined,
        gapQueued: false,
        suppressUntil: undefined,
        awaitingResync: false,
      };
      lanes.set(key, lane);
    }
    return lane;
  }

  function forgetIfIdle(lane: Lane): void {
    if (lane.active || lane.frames.length > lane.head) return;
    if (lane.suppressUntil !== undefined || lane.awaitingResync) return;
    lanes.delete(lane.key);
  }

  function write(bytes: Uint8Array): void {
    let accepted: boolean;
    try {
      accepted = outbound.write(bytes);
    } catch {
      // The stream failed: the transport reports a disconnect and serve() disposes this queue.
      accepted = false;
    }
    if (!accepted) blocked = true;
  }

  function enqueue(lane: Lane, bytes: Uint8Array, kind: FrameKind, now: number): void {
    lane.frames.push({ bytes, kind, queuedAt: now });
    lane.bytes += bytes.byteLength;
    queuedFrames += 1;
    queuedBytes += bytes.byteLength;
    if (kind === 'update') {
      lane.updateBytes += bytes.byteLength;
      lane.updateFrames += 1;
    }
    if (kind === 'gap') lane.gapQueued = true;
    if (!lane.active) {
      lane.active = true;
      ring.push(lane);
    }
  }

  function oldestUpdateAt(lane: Lane): number | undefined {
    if (lane.updateFrames === 0) return undefined;
    for (let index = lane.head; index < lane.frames.length; index += 1) {
      const frame = lane.frames[index]!;
      if (frame.kind === 'update') return frame.queuedAt;
    }
    return undefined;
  }

  /** Removes the queued frames of the given kinds; returns how many updates went, and bytes. */
  function remove(lane: Lane, kinds: ReadonlySet<FrameKind>): { frames: number; bytes: number } {
    const kept: QueuedFrame[] = [];
    let frames = 0;
    let bytes = 0;
    let removedBytes = 0;
    let removedFrames = 0;
    for (let index = lane.head; index < lane.frames.length; index += 1) {
      const frame = lane.frames[index]!;
      if (!kinds.has(frame.kind)) {
        kept.push(frame);
        continue;
      }
      removedFrames += 1;
      removedBytes += frame.bytes.byteLength;
      if (frame.kind === 'update') {
        frames += 1;
        bytes += frame.bytes.byteLength;
      }
      if (frame.kind === 'gap') lane.gapQueued = false;
    }
    lane.frames = kept;
    lane.head = 0;
    lane.bytes -= removedBytes;
    lane.updateBytes -= bytes;
    lane.updateFrames -= frames;
    queuedFrames -= removedFrames;
    queuedBytes -= removedBytes;
    return { frames, bytes };
  }

  const UPDATES: ReadonlySet<FrameKind> = new Set(['update']);
  const ATTACHMENT_SCOPED: ReadonlySet<FrameKind> = new Set(['update', 'scoped', 'gap']);

  /** Drops the lane's queued updates, queues one gap frame (unless one is still queued). */
  function drop(lane: Lane, reason: 'age' | 'size', now: number, extra = 0): void {
    const oldest = oldestUpdateAt(lane) ?? now;
    const removed = remove(lane, UPDATES);
    lane.awaitingResync = true;
    if (!lane.gapQueued) {
      const gap = lane.gap?.();
      if (gap) enqueue(lane, outbound.encode(gap), 'gap', now);
    }
    options.onDrop?.({
      lane: lane.key,
      reason,
      frames: removed.frames + (extra > 0 ? 1 : 0),
      bytes: removed.bytes + extra,
      oldestAgeMs: now - oldest,
    });
  }

  function suppressing(lane: Lane, now: number): boolean {
    if (lane.gapQueued) return true;
    if (lane.suppressUntil === undefined) return false;
    if (now < lane.suppressUntil) return true;
    lane.suppressUntil = undefined;
    return false;
  }

  function detachFromRing(lane: Lane): void {
    lane.active = false;
    lane.deficit = 0;
    if (inService === lane) inService = undefined;
    const index = ring.indexOf(lane);
    if (index >= 0) {
      ring.splice(index, 1);
      if (index < next) next -= 1;
    }
  }

  function pump(): void {
    if (pumping || disposed) return;
    pumping = true;
    try {
      while (!blocked && !disposed && ring.length > 0) {
        if (next >= ring.length) next = 0;
        const lane = ring[next]!;
        if (lane !== inService) lane.deficit += quantum;
        inService = lane;
        const now = clock.now();
        while (!blocked && !disposed && lane.head < lane.frames.length) {
          const frame = lane.frames[lane.head]!;
          if (
            frame.kind === 'update' &&
            now - frame.queuedAt > maxAgeMs &&
            lane.updateBytes > minAgeDropBytes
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
          if (frame.kind === 'update') {
            lane.updateBytes -= frame.bytes.byteLength;
            lane.updateFrames -= 1;
          }
          if (frame.kind === 'gap') {
            lane.gapQueued = false;
            lane.suppressUntil = now + suppressMs;
          }
          write(frame.bytes);
        }
        if (disposed) return;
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

  function writeOrQueue(lane: Lane, bytes: Uint8Array, kind: FrameKind, now: number): void {
    if (!blocked && queuedFrames === 0) {
      write(bytes);
      if (kind === 'gap') lane.suppressUntil = now + suppressMs;
      forgetIfIdle(lane);
      return;
    }
    enqueue(lane, bytes, kind, now);
    pump();
  }

  return {
    send(message, logLane) {
      if (disposed) return;
      const bytes = outbound.encode(message);
      const now = clock.now();
      if (logLane === undefined) {
        writeOrQueue(laneFor(ORDERED), bytes, 'kept', now);
        return;
      }
      // A result is owed to the client, and so is a non-retrying error: it tells the client the
      // attachment ended, and serve() detaches (discarding the lane) right after posting it.
      const kept =
        message.kind === 'result' || (message.kind === 'topic-error' && !message.retrying);
      writeOrQueue(laneFor(logLane), bytes, kept ? 'kept' : 'scoped', now);
    },
    sendDroppable(key, message, gap) {
      if (disposed) return;
      const now = clock.now();
      const existing = lanes.get(key);
      if (existing && suppressing(existing, now)) return;
      let bytes: Uint8Array;
      try {
        bytes = outbound.encode(message);
      } catch (error) {
        if (!isWireError(error, 'TOO_LARGE')) throw error;
        // Too large for one frame: dropped as under backpressure, so the resync is the log's tail.
        const lane = laneFor(key);
        lane.gap = gap;
        drop(lane, 'size', now);
        pump();
        return;
      }
      if (!blocked && queuedFrames === 0) {
        write(bytes);
        return;
      }
      const lane = laneFor(key);
      lane.gap = gap;
      const oldest = oldestUpdateAt(lane);
      if (
        oldest !== undefined &&
        now - oldest > maxAgeMs &&
        lane.updateBytes + bytes.byteLength > minAgeDropBytes
      ) {
        drop(lane, 'age', now, bytes.byteLength);
      } else if (lane.updateBytes + bytes.byteLength > maxBytes) {
        drop(lane, 'size', now, bytes.byteLength);
      } else {
        enqueue(lane, bytes, 'update', now);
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
      remove(lane, ATTACHMENT_SCOPED);
      lane.suppressUntil = undefined;
      lane.awaitingResync = false;
      lane.gap = undefined;
      if (lane.head >= lane.frames.length && lane.active) detachFromRing(lane);
      forgetIfIdle(lane);
    },
    queuedBytes: (lane) => (lane === undefined ? queuedBytes : (lanes.get(lane)?.updateBytes ?? 0)),
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeDrain();
      for (const lane of lanes.values()) {
        lane.frames = [];
        lane.gap = undefined;
      }
      lanes.clear();
      ring.length = 0;
      inService = undefined;
      queuedFrames = 0;
      queuedBytes = 0;
    },
  };
}
