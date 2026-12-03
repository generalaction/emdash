import { createManualClock } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ReplicaState } from '../live/replica/state';
import { LiveStateSource } from '../live/state/source';
import { client } from '../rpc/client';
import { createController } from '../rpc/controller';
import { expose } from '../state/bridge/expose';
import { remote } from '../state/bridge/remote';
import { cell, flushStateTurn, snapshot } from '../state/core';
import type { LiveSource } from './channel';
import type { Controller } from './controller';
import { defineContract, liveModel, liveState } from './define';
import { handleFor, link, liveController, MiB, settle } from './oversized-test-link';
import type { WireError } from './protocol';

const OVER = '"'.repeat(9 * MiB); // an 18 MiB frame once escaped

/** Counts the source's snapshots: every recheck of a too-large value takes one. */
function counting<T>(source: LiveStateSource<T>) {
  let snapshots = 0;
  const hooks: { afterSnapshot?: () => void } = {};
  const counted: LiveSource = {
    snapshot: () => {
      snapshots += 1;
      const taken = source.snapshot();
      const hook = hooks.afterSnapshot;
      hooks.afterSnapshot = undefined;
      hook?.();
      return taken;
    },
    subscribe: (cb) => source.subscribe(cb),
  };
  return {
    source: counted,
    hooks,
    get snapshots() {
      return snapshots;
    },
  };
}

describe('live values too large to send: recovery', () => {
  it('rechecks at most once per interval, with a trailing check that still recovers', async () => {
    const clock = createManualClock();
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const counted = counting(state);
    const h = link(
      liveController(new Map([['model', { source: counted.source, kind: 'liveModel' }]])),
      undefined,
      { clock }
    );
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), { clock });
    await replica.ready;
    state.replace({ text: OVER });
    await settle();
    const before = counted.snapshots;

    // 50 changes a second for a second, every one still too large.
    for (let i = 0; i < 50; i += 1) {
      state.replace({ text: OVER + String(i) });
      await clock.advanceBy(20);
      await settle(2);
    }
    await settle();
    expect(counted.snapshots - before).toBeLessThanOrEqual(2);

    // The last change shrinks the value; nothing changes after it. The trailing check finds it.
    state.replace({ text: 'small again' });
    await settle();
    expect(replica.current()).not.toEqual({ text: 'small again' });
    await clock.advanceBy(1_000);
    await settle(40);
    expect(replica.current()).toEqual({ text: 'small again' });
    expect(replica.stale).toBe(false);
    expect(h.disconnects).toEqual([]);
    await replica.dispose();
    h.close();
  });

  it('remote() opened on a value already too large shows the error, then recovers', async () => {
    const api = defineContract({
      doc: liveModel({
        key: z.object({ id: z.string() }),
        states: { content: liveState({ data: z.object({ text: z.string() }) }) },
        mutations: {},
      }),
    });
    const clock = createManualClock();
    const base = cell({ text: OVER });
    const controller = createController(api, { doc: expose(api.doc, { content: base }) });
    const h = link(controller as Controller, undefined, { clock });
    const model = remote(api.doc, client(api, h.connection).doc, { clock });
    const content = model({ id: 'one' }).states.content;
    const seen: string[] = [];
    const record = () => {
      const current = snapshot(content);
      const code = (current.error as WireError | undefined)?.code;
      seen.push(`${current.status}:${code ?? current.value?.text.slice(0, 5) ?? '-'}`);
    };
    content.__stateNode.observe(record, { immediate: true });
    await settle(40);
    flushStateTurn();
    expect(seen.at(-1)).toBe('error:TOO_LARGE');

    base.set({ text: 'small' });
    flushStateTurn();
    await settle(40);
    await clock.advanceBy(1_000);
    await settle(40);
    flushStateTurn();
    expect(seen.at(-1)).toBe('live:small');
    expect(h.disconnects).toEqual([]);
    h.close();
  });

  it('a replica served onward passes the error and the reseed on to the next follower', async () => {
    const clock = createManualClock();
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const upstream = link(
      liveController(new Map([['model', { source: state, kind: 'liveModel' }]])),
      undefined,
      { clock }
    );
    const middle = new ReplicaState<{ text: string }>(handleFor(upstream.connection, 'model'), {
      clock,
    });
    await middle.ready;
    const downstream = link(
      liveController(new Map([['model', { source: middle, kind: 'liveModel' }]]))
    );
    const leaf = new ReplicaState<{ text: string }>(handleFor(downstream.connection, 'model'), {
      clock,
    });
    const leafErrors: string[] = [];
    leaf.onError((error) => leafErrors.push(error.code));
    await leaf.ready;

    state.replace({ text: OVER });
    await settle(40);
    expect({ leafErrors, leafStale: leaf.stale }).toEqual({
      leafErrors: ['TOO_LARGE'],
      leafStale: true,
    });

    // Shrinks, and nothing changes after: the reseed itself must reach the leaf.
    state.replace({ text: 'recovered' });
    await clock.advanceBy(1_000);
    await settle(60);
    expect(middle.current()).toEqual({ text: 'recovered' });
    expect({ leaf: leaf.current(), leafStale: leaf.stale }).toEqual({
      leaf: { text: 'recovered' },
      leafStale: false,
    });
    expect([...upstream.disconnects, ...downstream.disconnects]).toEqual([]);
    await leaf.dispose();
    await middle.dispose();
    downstream.close();
    upstream.close();
  });

  it('reports the size error as the cause of the topic error', async () => {
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const h = link(liveController(new Map([['model', { source: state, kind: 'liveModel' }]])));
    const causes: string[] = [];
    await h.connection.attach('model', () => {}, {
      onReattachError: (error) => causes.push(JSON.stringify(error.cause ?? null)),
    });
    state.replace({ text: OVER });
    await settle();
    expect(causes).toHaveLength(1);
    expect(causes[0]).toContain('bytes encoded');
    h.close();
  });

  it('a value that shrinks while a recheck of it is out gets a trailing check', async () => {
    const clock = createManualClock();
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const counted = counting(state);
    const h = link(
      liveController(new Map([['model', { source: counted.source, kind: 'liveModel' }]])),
      undefined,
      { clock }
    );
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), { clock });
    await replica.ready;
    state.replace({ text: OVER });
    await settle();
    await clock.advanceBy(1_000);
    // The next change starts a recheck; right after it took its (oversized) snapshot, the value
    // shrinks. That check finds "too large"; the shrink must still be found by a trailing one.
    counted.hooks.afterSnapshot = () => state.replace({ text: 'shrunk' });
    state.replace({ text: OVER + '!' });
    await settle();
    expect(replica.stale).toBe(true);
    await clock.advanceBy(1_000);
    await settle(40);
    expect({ value: replica.current(), stale: replica.stale }).toEqual({
      value: { text: 'shrunk' },
      stale: false,
    });
    await replica.dispose();
    h.close();
  });

  it('never runs a pending recheck early or again after a refused refresh', async () => {
    const clock = createManualClock();
    const state = new LiveStateSource<{ text: string }>({ text: 'small' }, 1);
    const counted = counting(state);
    const h = link(
      liveController(new Map([['model', { source: counted.source, kind: 'liveModel' }]])),
      undefined,
      { clock }
    );
    const replica = new ReplicaState<{ text: string }>(handleFor(h.connection, 'model'), { clock });
    await replica.ready;
    state.replace({ text: OVER }); // t=0: too large; no check before t=1000
    await settle();
    await clock.advanceBy(100);
    state.replace({ text: OVER + '1' }); // t=100: a trailing check waits for t=1000
    await settle();
    await clock.advanceBy(100);
    const before = counted.snapshots;
    await expect(replica.refresh()).rejects.toMatchObject({ code: 'TOO_LARGE' }); // t=200
    await settle();
    expect(counted.snapshots).toBe(before + 1);
    await clock.advanceBy(799); // t=999
    await settle();
    expect(counted.snapshots).toBe(before + 1);
    await clock.advanceBy(1); // t=1000: the one trailing check
    await settle();
    expect(counted.snapshots).toBe(before + 2);
    await clock.advanceBy(60_000); // nothing changed since: no more checks, no resyncs
    await settle();
    expect(counted.snapshots).toBe(before + 2);
    expect(h.disconnects).toEqual([]);
    await replica.dispose();
    h.close();
  });
});
