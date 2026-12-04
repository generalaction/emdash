import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LiveFollower } from '../live/follower';
import { LiveLogSource } from '../live/log/source';
import { ReplicaJob } from '../live/replica/job';
import { ReplicaLog } from '../live/replica/log';
import { ReplicaState } from '../live/replica/state';
import { LiveStateSource } from '../live/state/source';
import type { LiveSnapshot } from './channel';
import {
  handleFor,
  link,
  liveController,
  MAX_FRAME_BYTES,
  MiB,
  settle,
} from './oversized-test-link';
import { WireError } from './protocol';

describe('a live model whose value cannot be sent', () => {
  it('reports TOO_LARGE once, never retries on a timer, and recovers when it shrinks', async () => {
    const clock = createManualClock();
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const h = link(
      liveController(new Map([['model', { source: state, kind: 'liveModel' }]])),
      undefined,
      { clock }
    );
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), { clock });
    const errors: WireError[] = [];
    replica.onError((error) => errors.push(error as WireError));
    await replica.ready;
    const snapshotsAfterReady = h.snapshots;

    // 9 MiB of quotes: an 18 MiB update frame.
    state.replace({ text: '"'.repeat(9 * MiB) });
    await settle();
    expect(errors.map((error) => error.code)).toEqual(['TOO_LARGE']);
    expect(replica.stale).toBe(true);

    // A burst of further oversized changes: no frames for them, no snapshot requests.
    for (let i = 0; i < 5; i += 1) state.replace({ text: '"'.repeat(9 * MiB + i + 1) });
    await settle();
    await clock.advanceBy(120_000);
    await settle();
    expect(h.snapshots).toBe(snapshotsAfterReady);
    expect(errors).toHaveLength(1);

    // A refresh while still too large: one snapshot, one TOO_LARGE rejection, no retry.
    await expect(replica.refresh()).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await clock.advanceBy(120_000);
    await settle();
    expect(h.snapshots).toBe(snapshotsAfterReady + 1);

    // Everything else on the link is fine.
    await expect(h.connection.call('ping', {})).resolves.toBe('pong');

    // A smaller value recovers the subscription.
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

  it('settles a job whose result is too large instead of leaving it pending', async () => {
    const running = { status: 'running', startedAt: 1, progress: [], progressCount: 0 };
    const job = new LiveStateSource<Record<string, unknown>>(running, 1);
    const h = link(liveController(new Map([['job:1', { source: job, kind: 'liveJob' }]])));
    const def = { progress: z.unknown(), result: z.unknown(), error: z.unknown() };
    const replica = new ReplicaJob(
      {
        def,
        handle: (id: string) => handleFor(h.connection, `job:${id}`),
        cancel: async () => {},
      } as never,
      '1'
    );
    await replica.ready;
    const snapshotsAfterReady = h.snapshots;
    job.replace({
      status: 'succeeded',
      startedAt: 1,
      finishedAt: 2,
      progress: [],
      result: 'x'.repeat(MAX_FRAME_BYTES),
    });
    await expect(replica.result).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await settle();
    expect(h.snapshots).toBe(snapshotsAfterReady);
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
    const tooLarge: WireError[] = [];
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
        onTooLarge: (error) => tooLarge.push(error),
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
    expect({ refetches, tooLarge: tooLarge.length, stale: follower.stale }).toEqual({
      refetches: 1,
      tooLarge: 1,
      stale: true,
    });
    follower.dispose();
  });

  /**
   * A follower whose refetches the test answers one by one: `answer(snapshot)` or `tooLarge()`.
   * Values are strings; an update replaces the value.
   */
  function scripted(clock: ReturnType<typeof createManualClock>) {
    const pending: Array<{
      resolve: (s: LiveSnapshot<unknown>) => void;
      reject: (e: unknown) => void;
    }> = [];
    let value: unknown;
    const follower = new LiveFollower<unknown>(
      () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
      {
        seed: (snapshot) => {
          value = snapshot.data;
        },
        apply: (update) => {
          value = (update.delta as { value: unknown }).value;
          return { ok: true };
        },
      },
      { label: 'test', clock, onResyncFailed: () => ({ kind: 'retry', delayMs: 250 }) }
    );
    const snapshotAt = (sequence: number, data: unknown) =>
      ({ generation: 1, sequence, timestamp: 0, data }) as LiveSnapshot<unknown>;
    const update = (sequence: number, data: unknown) => ({
      generation: 1,
      baseSequence: sequence - 1,
      sequence,
      timestamp: 0,
      delta: { value: data },
    });
    return {
      follower,
      pending,
      snapshotAt,
      update,
      get value() {
        return value;
      },
      tooLarge() {
        pending.shift()?.reject(new WireError('TOO_LARGE', 'snapshot too large'));
      },
    };
  }

  it.each(['while the oversized fetch is in flight', 'in the same tick as its error reply'])(
    'refetches a value that shrank %s (it is not lost with the held updates)',
    async (when) => {
      const clock = createManualClock();
      const h = scripted(clock);
      h.follower.seed(h.snapshotAt(1, 'small'));
      // Sequence 2 made the value too large: the follower misses it and resyncs.
      h.follower.applyUpdate(h.update(3, 'x') as never);
      expect(h.pending).toHaveLength(1);
      if (when === 'while the oversized fetch is in flight') {
        h.follower.applyUpdate(h.update(4, 'shrunk') as never);
        h.tooLarge();
      } else {
        h.tooLarge();
        h.follower.applyUpdate(h.update(4, 'shrunk') as never);
      }
      await settle();
      // The held update was the shrink: it cannot be applied without a base, so refetch, once
      // the too-large rate limit allows.
      await clock.advanceBy(1_000);
      await settle();
      expect(h.pending).toHaveLength(1);
      h.pending.shift()?.resolve(h.snapshotAt(4, 'shrunk'));
      await settle();
      expect({ value: h.value, stale: h.follower.stale }).toEqual({
        value: 'shrunk',
        stale: false,
      });
      h.follower.dispose();
    }
  );

  it('does not let a trailing resync from before a refresh fire early or for nothing', async () => {
    const clock = createManualClock();
    const h = scripted(clock);
    h.follower.seed(h.snapshotAt(1, 'small'));
    // t=0: a change that is too large; its resync is refused.
    h.follower.applyUpdate(h.update(3, 'x') as never);
    h.tooLarge();
    await settle();
    // t=500: another change waits for the rate limit (a trailing resync at t=1000).
    await clock.advanceBy(500);
    h.follower.applyUpdate(h.update(5, 'y') as never);
    await settle();
    expect(h.pending).toHaveLength(0);
    // t=600: a refresh fetches at once (serving that change too) and is refused as well.
    const refreshed = h.follower.refresh().catch((error: WireError) => error.code);
    await settle();
    expect(h.pending).toHaveLength(1);
    h.tooLarge();
    expect(await refreshed).toBe('TOO_LARGE');
    // Nothing changed since: no fetch at t=1000 from the old timer, nor later.
    await clock.advanceBy(400);
    await settle();
    expect(h.pending).toHaveLength(0);
    await clock.advanceBy(60_000);
    await settle();
    expect(h.pending).toHaveLength(0);
    h.follower.dispose();
  });
});
