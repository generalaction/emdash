// Test support for the live follower tests. Not exported. It imports Wire, so
// replica/isolation.test.ts, which sets NODE_ENV before Wire loads, must not import it.
import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import { z } from 'zod';
import type { LiveSnapshot, LiveUpdate } from '../api/channel';
import { WireError } from '../api/protocol';
import { resyncMarkStale, resyncRetry } from './follower';
import { LiveStateClient, LiveStateSource } from './state';

export const stateSchema = z.object({ count: z.number(), log: z.array(z.number()) });
export type State = z.infer<typeof stateSchema>;

const disconnected = () => new WireError('DISCONNECTED', 'Wire transport disconnected');

export async function turns(count = 20): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

/** Lets the memory transport and promise chains run (no real-time wait). */
export async function settleTransport(clock?: ManualClock): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await turns();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (clock) await clock.advanceBy(0);
  }
}

/** A deterministic generator, so every failure reproduces from its seed. */
export function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

/** A follower with manually answered refetches over a connection that can drop. */
export function harness(
  options: { policy?: 'retry' | 'stale'; snapshotAt?: 'request' | 'answer' } = {}
) {
  const clock = createManualClock();
  const source = new LiveStateSource<State>({ count: 0, log: [] }, 1);
  const pending: Array<{ answer: () => void }> = [];
  let connected = true;
  /** A layer behind the topic (a worker link) fails snapshots while frames keep flowing. */
  let snapshotsDown = false;
  let refetches = 0;
  let violation: string | undefined;
  let cursor: number | undefined;
  const client: LiveStateClient<State> = new LiveStateClient<State>(
    stateSchema,
    () => {
      refetches += 1;
      const requestedAt = source.snapshot();
      return new Promise<LiveSnapshot<State>>((resolve, reject) => {
        pending.push({
          answer: () => {
            // A connection that dropped while the request was out fails it.
            if (!connected || snapshotsDown) reject(disconnected());
            else resolve(options.snapshotAt === 'request' ? requestedAt : source.snapshot());
          },
        });
      });
    },
    () => {},
    {
      clock,
      onResyncFailed: options.policy === 'stale' ? resyncMarkStale() : resyncRetry(),
      onSeeded: () => {
        cursor = client.cursor?.sequence;
      },
      onApplied: (update) => {
        if (cursor !== undefined && update.sequence !== cursor + 1)
          violation ??= `applied ${update.sequence} after ${cursor}`;
        cursor = update.sequence;
      },
    }
  );
  client.seed(source.snapshot());
  // The ordered stream from the source; delivery is explicit, like a transport.
  const stream: LiveUpdate[] = [];
  source.subscribe((update) => stream.push(update));
  return {
    clock,
    source,
    client,
    stream,
    get refetches() {
      return refetches;
    },
    get pending() {
      return pending.length;
    },
    get violation() {
      return violation;
    },
    bump() {
      source.produce((draft) => {
        draft.count += 1;
        draft.log.push(draft.count);
      });
    },
    deliver() {
      const update = stream.shift();
      if (update) client.applyUpdate(update);
    },
    /** The peer floods `count` frames at once (past the hold buffer's cap if large enough). */
    flood(count: number) {
      const generation = client.cursor?.generation ?? 1;
      for (let i = 0; i < count; i += 1) {
        client.applyUpdate({
          generation,
          baseSequence: 10_000 + i,
          sequence: 10_001 + i,
          timestamp: 0,
          delta: [{ op: 'replace', path: ['missing', 'x'], value: i }],
        });
      }
    },
    /**
     * The peer sends this frame with a patch that cannot be applied (it reaches through a key
     * the state does not own, or through `__proto__`), in place of the real one.
     */
    deliverUnappliable(proto: boolean) {
      const update = stream.shift();
      if (!update) return;
      client.applyUpdate({
        ...update,
        delta: proto
          ? [{ op: 'add', path: ['__proto__', 'polluted'], value: 'yes' }]
          : [{ op: 'replace', path: ['missing', 'x'], value: 1 }],
      });
    },
    answer() {
      pending.shift()?.answer();
    },
    /** Snapshots fail with DISCONNECTED without the topic detaching: no reattach will come. */
    setSnapshotsDown(down: boolean) {
      snapshotsDown = down;
    },
    /** The transport drops: what was in flight on it is lost. */
    disconnect() {
      connected = false;
      stream.length = 0;
    },
    /**
     * The transport is back; the connection re-attaches and the replica invalidates. Like the
     * real connection, this happens once per reconnection, never while already connected.
     */
    reconnect(reattach = true) {
      if (connected) return;
      connected = true;
      if (reattach) client.invalidate();
    },
  };
}
