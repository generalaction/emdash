import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { LiveFollower } from '../live/follower';
import { LiveLogSource } from '../live/log/source';
import { ReplicaLog } from '../live/replica/log';
import { ReplicaState } from '../live/replica/state';
import { LiveStateSource } from '../live/state/source';
import type { LiveSnapshot } from './channel';
import { handleFor, link, liveController, MiB, settle } from './oversized-test-link';
import { WireError } from './protocol';

describe('a live model whose value cannot be sent', () => {
  it('goes stale with TOO_LARGE, never retries on a timer, and recovers when it shrinks', async () => {
    const clock = createManualClock();
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const h = link(liveController(new Map([['model', { source: state, kind: 'liveModel' }]])));
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), { clock });
    await replica.ready;
    const snapshotsAfterReady = h.snapshots;

    // 9 MiB of quotes: an 18 MiB update frame. The server sends a gap instead; the client's
    // resync snapshot is refused as TOO_LARGE once, and the follower gives up: stale, no timer.
    state.replace({ text: '"'.repeat(9 * MiB) });
    await settle();
    expect(replica.stale).toBe(true);
    expect(h.snapshots).toBe(snapshotsAfterReady + 1);
    await clock.advanceBy(120_000);
    await settle();
    expect(h.snapshots).toBe(snapshotsAfterReady + 1);

    // A refresh while still too large: one snapshot, one TOO_LARGE rejection, no retry.
    await expect(replica.refresh()).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await clock.advanceBy(120_000);
    await settle();
    expect(h.snapshots).toBe(snapshotsAfterReady + 2);

    // A burst of further changes: the first resyncs (the last was long ago), the rest of the burst
    // waits for one trailing resync at the end of the interval; then nothing more (no timer loop).
    for (let i = 0; i < 10; i += 1) {
      state.replace({ text: '"'.repeat(9 * MiB + i + 1) });
      await settle(4);
    }
    await settle();
    expect(h.snapshots).toBe(snapshotsAfterReady + 3);
    await clock.advanceBy(1_000);
    await settle();
    expect(h.snapshots).toBe(snapshotsAfterReady + 4);
    await clock.advanceBy(120_000);
    await settle();
    expect(h.snapshots).toBe(snapshotsAfterReady + 4);

    // Everything else on the link is fine.
    await expect(h.connection.call('ping', {})).resolves.toBe('pong');

    // The next change after the value fits recovers the subscription (by the trailing resync).
    state.replace({ text: 'small again' });
    await settle(40);
    await clock.advanceBy(1_000);
    await settle(40);
    expect(replica.current()).toEqual({ text: 'small again' });
    expect(replica.stale).toBe(false);
    state.replace({ text: 'and updates flow' });
    await settle();
    expect(replica.current()).toEqual({ text: 'and updates flow' });
    expect(h.disconnects).toEqual([]);
    await replica.dispose();
    h.close();
  });

  it('resyncs a live log whose chunk is too large to its trimmed tail', async () => {
    const log = new LiveLogSource({ generation: 1 });
    const h = link(liveController(new Map([['log', { source: log, kind: 'liveLog' }]])));
    const replica = new ReplicaLog(handleFor(h.connection, 'log'));
    await replica.ready;
    log.append('first line\n');
    await settle();
    log.append(`${'\u001b'.repeat(3 * MiB)}\nlast line\n`);
    await settle(60);
    expect(replica.text().endsWith('last line\n')).toBe(true);
    expect(replica.text().length).toBeLessThan(256 * 1024);
    log.append('after\n');
    await settle();
    expect(replica.text().endsWith('after\n')).toBe(true);
    expect(h.disconnects).toEqual([]);
    await replica.dispose();
    h.close();
  });

  it('gives up a resync whose snapshot is too large instead of retrying on a timer', async () => {
    const clock = createManualClock();
    let refetches = 0;
    const follower = new LiveFollower<unknown>(
      async () => {
        refetches += 1;
        throw new WireError('TOO_LARGE', 'Wire response for snapshot is too large to send');
      },
      { seed: () => {}, apply: () => ({ ok: true }) },
      {
        label: 'test',
        clock,
        onResyncFailed: () => ({ kind: 'retry', delayMs: 250 }),
      }
    );
    follower.seed({
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: null,
    } as LiveSnapshot<unknown>);
    await expect(follower.refresh()).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await clock.advanceBy(60_000);
    await settle();
    expect({ refetches, stale: follower.stale }).toEqual({ refetches: 1, stale: true });
    follower.dispose();
  });
});
