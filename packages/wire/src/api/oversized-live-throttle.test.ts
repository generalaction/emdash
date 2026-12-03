import type { Clock } from '@emdash/shared/scheduling';
import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LiveJobClient } from '../live/job/client';
import { ReplicaJob } from '../live/replica/job';
import { ReplicaState } from '../live/replica/state';
import { LiveStateSource } from '../live/state/source';
import { client } from '../rpc/client';
import { createController } from '../rpc/controller';
import { expose } from '../state/bridge/expose';
import { remote } from '../state/bridge/remote';
import { cell, flushStateTurn, snapshot } from '../state/core';
import type { LiveSource, LiveSubscribeOptions } from './channel';
import type { Controller } from './controller';
import { defineContract, liveModel, liveState } from './define';
import { handleFor, link, liveController, MiB, settle } from './oversized-test-link';
import { WireError } from './protocol';

const OVER = '"'.repeat(9 * MiB); // an 18 MiB frame once escaped

/**
 * The server's clock: the manual clock's time plus `extra`, which a test bumps synchronously to
 * make a snapshot or an encode "take" time. Counts the timers still pending.
 */
function serverClock(manual: ReturnType<typeof createManualClock>) {
  let extra = 0;
  let pending = 0;
  const clock: Clock = {
    now: () => manual.now() + extra,
    schedule(delayMs, callback, options) {
      pending += 1;
      let open = true;
      const close = () => {
        if (open) pending -= 1;
        open = false;
      };
      const handle = manual.schedule(
        delayMs,
        () => {
          close();
          callback();
        },
        options
      );
      return {
        dispose() {
          close();
          handle.dispose();
        },
      } as ReturnType<Clock['schedule']>;
    },
    sleep: (delayMs, options) => manual.sleep(delayMs, options),
  };
  return {
    clock,
    spend(ms: number) {
      extra += ms;
    },
    get pending() {
      return pending;
    },
  };
}

/** A model source whose snapshots and gaps the test controls. */
function controlled(state: LiveStateSource<{ text: string }>) {
  let snapshots = 0;
  let duringSnapshot: (() => void) | undefined;
  let subscribers = 0;
  const options: LiveSubscribeOptions[] = [];
  const source: LiveSource = {
    snapshot: () => {
      snapshots += 1;
      const taken = state.snapshot();
      duringSnapshot?.();
      return taken;
    },
    subscribe: (cb, subscribeOptions) => {
      subscribers += 1;
      if (subscribeOptions) options.push(subscribeOptions);
      const unsubscribe = state.subscribe(cb);
      return () => {
        subscribers -= 1;
        unsubscribe();
      };
    },
  };
  return {
    source,
    gap: () => options.forEach((o) => o.onGap?.()),
    set duringSnapshot(fn: (() => void) | undefined) {
      duringSnapshot = fn;
    },
    get snapshots() {
      return snapshots;
    },
    get subscribers() {
      return subscribers;
    },
  };
}

function setup(onServerEncode?: (kind: string, spend: (ms: number) => void) => void) {
  const manual = createManualClock();
  const server = serverClock(manual);
  const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
  const model = controlled(state);
  const h = link(
    liveController(new Map([['model', { source: model.source, kind: 'liveModel' }]])),
    undefined,
    { clock: server.clock },
    onServerEncode ? (message) => onServerEncode(message.kind, server.spend) : undefined
  );
  return { manual, server, state, model, h };
}

describe('the recheck of a too-large value', () => {
  it('does not count time spent waiting for the source (a 60 s stall)', async () => {
    const { manual, server, state, model, h } = setup();
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), {
      clock: manual,
    });
    await replica.ready;
    state.replace({ text: OVER });
    await settle();
    await manual.advanceBy(1_000);
    // The next check's snapshot stalls for a minute (a suspended laptop, a slow git show).
    model.duringSnapshot = () => server.spend(60_000);
    state.replace({ text: OVER + '1' });
    await settle();
    model.duringSnapshot = undefined;
    state.replace({ text: 'small again' });
    await settle();
    await manual.advanceBy(1_000);
    await settle(40);
    expect(replica.current()).toEqual({ text: 'small again' });
    await replica.dispose();
    h.close();
  });

  it.each([
    [500, 4_500],
    [5_000, 15_000],
  ])('waits nine times the encoding cost (%i ms), at most 15 s (%i ms)', async (cost, interval) => {
    let slow = false;
    const { manual, state, h } = setup((kind, spend) => {
      if (slow && kind === 'result') spend(cost);
    });
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), {
      clock: manual,
    });
    await replica.ready;
    state.replace({ text: OVER });
    await settle();
    await manual.advanceBy(1_000);
    slow = true;
    state.replace({ text: OVER + '1' }); // a check whose encoding takes `cost`
    await settle();
    slow = false;
    state.replace({ text: 'small again' });
    await settle();
    await manual.advanceBy(interval - 100);
    await settle(40);
    expect(replica.stale).toBe(true);
    await manual.advanceBy(100);
    await settle(40);
    expect(replica.current()).toEqual({ text: 'small again' });
    await replica.dispose();
    h.close();
  });

  it('ends when a snapshot of the value is sent: later changes are not held back', async () => {
    const { manual, server, state, h } = setup();
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), {
      clock: manual,
    });
    await replica.ready;
    state.replace({ text: OVER });
    await settle();
    await manual.advanceBy(100);
    state.replace({ text: 'shrunk-1' }); // held; the check waits for t=1000
    await settle();
    await replica.refresh();
    expect(replica.current()).toEqual({ text: 'shrunk-1' });
    expect(server.pending).toBe(0);
    state.replace({ text: 'shrunk-2' }); // must arrive now, not when the old timer fires
    await settle(40);
    expect(replica.current()).toEqual({ text: 'shrunk-2' });
    await replica.dispose();
    h.close();
  });

  it('still reports a value that grew again right after the snapshot that cleared it', async () => {
    const { manual, state, model, h } = setup();
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), {
      clock: manual,
    });
    await replica.ready;
    state.replace({ text: OVER });
    await settle();
    await manual.advanceBy(100);
    state.replace({ text: 'shrunk' });
    await settle();
    // The refresh's snapshot (fits) is taken; right after, the value grows again.
    model.duringSnapshot = () => state.replace({ text: OVER + '2' });
    await replica.refresh().catch(() => undefined);
    model.duringSnapshot = undefined;
    await settle(40);
    await manual.advanceBy(1_000);
    await settle(40);
    expect({ error: replica.error?.code, stale: replica.stale }).toEqual({
      error: 'TOO_LARGE',
      stale: true,
    });
    await replica.dispose();
    h.close();
  });

  it('keeps a source gap back while the value is too large', async () => {
    const { manual, state, model, h } = setup();
    let gaps = 0;
    await h.connection.attach('model', () => {}, { onReattach: () => (gaps += 1) });
    state.replace({ text: OVER });
    await settle();
    model.gap();
    await settle();
    expect(gaps).toBe(0);
    await manual.advanceBy(60_000);
    h.close();
  });

  it('opened on a value already too large, sends nothing for a further oversized change', async () => {
    const { state, h } = setup();
    state.replace({ text: OVER });
    const errors: string[] = [];
    await h.connection.attach('model', () => {}, {
      onReattachError: (error) => errors.push(error.code),
    });
    await expect(h.connection.snapshot('model')).rejects.toMatchObject({ code: 'TOO_LARGE' });
    state.replace({ text: OVER + '1' });
    await settle();
    expect(errors).toEqual([]);
    h.close();
  });

  it.each(['detach', 'disconnect'])('leaves no recheck timer behind on %s', async (end) => {
    const { manual, server, state, model, h } = setup();
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), {
      clock: manual,
    });
    await replica.ready;
    state.replace({ text: OVER });
    await settle();
    state.replace({ text: OVER + '1' }); // arms the recheck timer
    await settle();
    expect(server.pending).toBe(1);
    const snapshots = model.snapshots;
    if (end === 'detach') await replica.dispose();
    else h.close();
    await settle();
    expect(server.pending).toBe(0);
    await manual.advanceBy(60_000);
    await settle();
    expect(model.snapshots).toBe(snapshots);
    if (end === 'detach') h.close();
    else await replica.dispose();
  });
});

describe('subscribers of a value that becomes too large', () => {
  it('remote() opened on a small value shows the error when it grows, then recovers', async () => {
    const api = defineContract({
      doc: liveModel({
        key: z.object({ id: z.string() }),
        states: { content: liveState({ data: z.object({ text: z.string() }) }) },
        mutations: {},
      }),
    });
    const manual = createManualClock();
    const base = cell({ text: 'small' });
    const controller = createController(api, { doc: expose(api.doc, { content: base }) });
    const h = link(controller as Controller, undefined, { clock: manual });
    const content = remote(api.doc, client(api, h.connection).doc, { clock: manual })({
      id: 'one',
    }).states.content;
    const seen: string[] = [];
    content.__stateNode.observe(
      () => {
        const current = snapshot(content);
        const code = (current.error as WireError | undefined)?.code;
        seen.push(`${current.status}:${code ?? current.value?.text.slice(0, 5) ?? '-'}`);
      },
      { immediate: true }
    );
    await settle(40);
    flushStateTurn();
    expect(seen.at(-1)).toBe('live:small');
    base.set({ text: OVER });
    flushStateTurn();
    await settle(40);
    flushStateTurn();
    expect(seen.at(-1)).toBe('error:TOO_LARGE');
    base.set({ text: 'again' });
    flushStateTurn();
    await manual.advanceBy(1_000);
    await settle(40);
    flushStateTurn();
    expect(seen.at(-1)).toBe('live:again');
    h.close();
  });

  it('a second follower of an onward replica that went too large gets the error', async () => {
    const manual = createManualClock();
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const upstream = link(
      liveController(new Map([['model', { source: state, kind: 'liveModel' }]])),
      undefined,
      { clock: manual }
    );
    const middle = new ReplicaState<{ text: string }>(handleFor(upstream.connection, 'model'), {
      clock: manual,
    });
    await middle.ready;
    state.replace({ text: OVER });
    await settle(40);
    expect(middle.error?.code).toBe('TOO_LARGE');
    // Attaches only now, after the middle replica went too large.
    const downstream = link(
      liveController(new Map([['model', { source: middle, kind: 'liveModel' }]]))
    );
    const leaf = new ReplicaState<{ text: string }>(handleFor(downstream.connection, 'model'), {
      clock: manual,
    });
    await leaf.ready;
    expect({ error: leaf.error?.code, stale: leaf.stale }).toEqual({
      error: 'TOO_LARGE',
      stale: true,
    });
    await leaf.dispose();
    await middle.dispose();
    downstream.close();
    upstream.close();
  });

  it('a job whose first snapshot is already too large fails and lets go of the source', async () => {
    const done = {
      status: 'succeeded',
      startedAt: 1,
      finishedAt: 2,
      progress: [],
      result: 'x'.repeat(17 * MiB),
    };
    const job = controlled(new LiveStateSource(done as never, 1));
    const h = link(liveController(new Map([['job:1', { source: job.source, kind: 'liveJob' }]])));
    const replica = new ReplicaJob(
      {
        def: { progress: z.unknown(), result: z.unknown(), error: z.unknown() },
        handle: (id: string) => handleFor(h.connection, `job:${id}`),
        cancel: async () => {},
      } as never,
      '1'
    );
    void replica.ready.catch(() => undefined);
    let outcome = 'pending';
    replica.result.then(
      () => (outcome = 'resolved'),
      (error: WireError) => (outcome = error.code)
    );
    await settle(40);
    expect({ outcome, subscribers: job.subscribers }).toEqual({
      outcome: 'TOO_LARGE',
      subscribers: 0,
    });
    await replica.dispose();
    h.close();
  });

  /**
   * Two hops, as the app reaches a remote file: upstream serve() -> middle ReplicaState (desktop
   * main) -> downstream serve() -> followers (renderer). Both servers run on the same manual clock.
   */
  async function twoHops() {
    const manual = createManualClock();
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const upstream = link(
      liveController(new Map([['model', { source: state, kind: 'liveModel' }]])),
      undefined,
      { clock: manual }
    );
    const middle = new ReplicaState<{ text: string }>(handleFor(upstream.connection, 'model'), {
      clock: manual,
    });
    await middle.ready;
    const hop2 = serverClock(manual);
    const downstream = link(
      liveController(new Map([['model', { source: middle, kind: 'liveModel' }]])),
      undefined,
      { clock: hop2.clock }
    );
    const followers: ReplicaState<{ text: string }>[] = [];
    const follow = async () => {
      const follower = new ReplicaState<{ text: string }>(
        handleFor(downstream.connection, 'model'),
        { clock: manual }
      );
      followers.push(follower);
      await follower.ready;
      return follower;
    };
    const view = (follower: ReplicaState<{ text: string }>) =>
      follower.error ? `error:${follower.error.code}` : `live:${follower.current().text}`;
    return {
      manual,
      state,
      middle,
      hop2,
      follow,
      view,
      async close() {
        for (const follower of followers) await follower.dispose();
        await middle.dispose();
        downstream.close();
        upstream.close();
        expect([...upstream.disconnects, ...downstream.disconnects]).toEqual([]);
      },
    };
  }

  it.each([1, 3])(
    '%i follower(s) attaching while the middle is too large recover when it shrinks',
    async (count) => {
      const t = await twoHops();
      t.state.replace({ text: OVER });
      await settle(40);
      expect(t.middle.error?.code).toBe('TOO_LARGE');
      const followers = [];
      for (let i = 0; i < count; i += 1) followers.push(await t.follow());
      expect(followers.map(t.view)).toEqual(followers.map(() => 'error:TOO_LARGE'));
      t.state.replace({ text: 'small again' });
      await settle(40);
      await t.manual.advanceBy(1_000);
      await settle(60);
      expect(followers.map(t.view)).toEqual(followers.map(() => 'live:small again'));
      expect(t.hop2.pending).toBe(0);
      await t.close();
    }
  );

  it('a follower attaching after the middle recovered (none attached meanwhile) gets the value', async () => {
    const t = await twoHops();
    t.state.replace({ text: OVER });
    await settle(40);
    t.state.replace({ text: 'small again' });
    await settle(40);
    await t.manual.advanceBy(1_000);
    await settle(40);
    expect(t.middle.current()).toEqual({ text: 'small again' });
    const follower = await t.follow();
    expect(t.view(follower)).toBe('live:small again');
    await t.close();
  });

  it('a follower stays in the error while the middle resyncs still too large, then recovers', async () => {
    const t = await twoHops();
    t.state.replace({ text: OVER });
    await settle(40);
    const follower = await t.follow();
    // The middle resyncs (as after a reconnect) while the value is still too large.
    await t.middle.refresh().catch(() => undefined);
    await settle(40);
    await t.manual.advanceBy(5_000);
    await settle(40);
    expect(t.view(follower)).toBe('error:TOO_LARGE');
    t.state.replace({ text: 'small again' });
    await settle(40);
    await t.manual.advanceBy(1_000);
    await settle(60);
    expect(t.view(follower)).toBe('live:small again');
    await t.close();
  });

  it('a subscriber added after a seeded replica went too large gets the current error', async () => {
    const t = await twoHops();
    t.state.replace({ text: OVER });
    await settle(40);
    expect(t.middle.error?.code).toBe('TOO_LARGE');
    const errors: string[] = [];
    const unsubscribe = await t.middle.subscribe(() => {}, {
      onError: (error, context) => errors.push(`${(error as WireError).code}:${context.retrying}`),
    });
    await settle();
    expect(errors).toEqual(['TOO_LARGE:true']);
    unsubscribe();
    // Once it fits again, a new subscriber is not told an old error.
    t.state.replace({ text: 'small again' });
    await t.manual.advanceBy(1_000);
    await settle(40);
    const later: string[] = [];
    const unsubscribeLater = await t.middle.subscribe(() => {}, {
      onError: (error) => later.push((error as WireError).code),
    });
    await settle();
    expect(later).toEqual([]);
    unsubscribeLater();
    await t.close();
  });

  it.each(['replica.onError', 'a subscriber onError'])(
    'a subscriber added inside %s while the error is delivered gets it once',
    async (where) => {
      const t = await twoHops();
      const errors: string[] = [];
      const unsubscribers: (() => void)[] = [];
      let added = false;
      const addLate = () => {
        if (added) return;
        added = true;
        unsubscribers.push(
          t.middle.subscribe(() => {}, {
            onError: (error) => errors.push((error as WireError).code),
          })
        );
      };
      if (where === 'replica.onError') unsubscribers.push(t.middle.onError(addLate));
      else unsubscribers.push(t.middle.subscribe(() => {}, { onError: addLate }));
      t.state.replace({ text: OVER });
      await settle(40);
      expect(t.middle.error?.code).toBe('TOO_LARGE');
      expect(errors).toEqual(['TOO_LARGE']);
      for (const unsubscribe of unsubscribers) unsubscribe();
      await t.close();
    }
  );

  it.each(['disposed', 'unsubscribed'])(
    'a subscriber of a too-large replica gets no error when %s before it is told',
    async (how) => {
      const t = await twoHops();
      t.state.replace({ text: OVER });
      await settle(40);
      expect(t.middle.error?.code).toBe('TOO_LARGE');
      const errors: string[] = [];
      const unsubscribe = t.middle.subscribe(() => {}, {
        onError: (error) => errors.push((error as WireError).code),
      });
      if (how === 'disposed') void t.middle.dispose();
      else unsubscribe();
      await settle();
      expect(errors).toEqual([]);
      await t.close();
    }
  );
});

describe('a job whose state cannot be transferred', () => {
  function jobClient() {
    const clock = createManualClock();
    const job = new LiveJobClient<unknown, unknown, unknown>(z.any(), {
      refetchSnapshot: () => new Promise(() => {}),
      onResyncFailed: () => ({ kind: 'give-up' }),
      clock,
    });
    job.seed({
      generation: 1,
      sequence: 0,
      timestamp: 0,
      data: { status: 'running', startedAt: 1, progress: [], progressCount: 0 },
    });
    void job.result.catch(() => undefined);
    return { job, clock };
  }

  it('fails waiters for its terminal state or progress with the same error, not a timeout', async () => {
    const { job, clock } = jobClient();
    const terminal = job.waitForTerminal(60_000).catch((error: Error) => error);
    const progress = job.waitForProgressCount(5, 60_000).catch((error: Error) => error);
    const failure = new WireError('TOO_LARGE', "Wire live value 'job:1' is too large to send");
    job.fail(failure);
    await clock.advanceBy(1);
    expect(await terminal).toBe(failure);
    expect(await progress).toBe(failure);
    // Waiting after the failure fails the same way, at once.
    await expect(job.waitForTerminal(60_000)).rejects.toBe(failure);
    await expect(job.waitForProgressCount(5, 60_000)).rejects.toBe(failure);
    await expect(job.result).rejects.toBe(failure);
    job.dispose();
  });
});
