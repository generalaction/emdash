import { createScope, type Scope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { observe, snapshot } from './core';
import { query, type Query } from './query';

/**
 * Laws of a `query()` over a server whose value changes, model-based (`fc.commands`) over server
 * writes with a poke (`invalidate`), mutations acknowledged through `refresh({ mutationIds })`,
 * write-through `settle`s,
 * observers coming and going, fetches resolving or failing in any order, and clock steps:
 *
 * 1. A completed fetch is shown: once a fetch resolves, the query shows its value unless a later
 *    fetch already committed; and if a `settle` happened after that fetch started, the fetch is
 *    discarded and the value shown before it resolved stays.
 * 2. Convergence: when a new observer arrives and the system is driven to quiescence (fire
 *    timers, answer every fetch), the query shows the server's value with status `live`,
 *    including after a failed fetch.
 * 3. Every acknowledgement arrives: every mutation id passed to `refresh` appears in the
 *    `mutationIds` of some committed snapshot by quiescence, across superseded, coalesced and
 *    failed fetches.
 *
 * Not covered: revalidation timers (`revalidateEveryMs`), lanes and custom equality. A query whose
 * revalidation timer never re-arms passes.
 *
 * Guards:
 * - f5a52821b1 refetch a query after a failed fetch (a failed query kept its error forever)
 * - cfe2c083ce preserve in-flight query results on invalidation (an invalidation during a fetch
 *   discarded its result)
 * - a732fc8e7d kernel defect fixes, part (i): mutation acks attach to whichever commit settles
 *   the query (ids of coalesced or failed fetches were lost)
 */

type Pending = {
  value: number;
  /** Settles that had happened when this fetch started. */
  settlesAtStart: number;
  resolve: (value: number) => void;
  reject: (error: Error) => void;
};

class World {
  readonly clock = createManualClock();
  readonly scope: Scope = createScope({ label: 'property' });
  server = 0;
  /** Write-through settles so far. */
  settles = 0;
  readonly pending: Pending[] = [];
  readonly acked = new Set<string>();
  readonly requested = new Set<string>();
  observer: Scope | undefined;
  mutations = 0;
  readonly query: Query<number> = query<number>({
    scope: this.scope,
    clock: this.clock,
    debounceMs: 1,
    // Records every committed snapshot's acknowledgements without observing the query.
    instrumentation: {
      nodePublished: () => this.record(this.query.__stateNode.currentSnapshot().mutationIds),
    },
    fetch: () =>
      new Promise<number>((resolve, reject) =>
        this.pending.push({ value: this.server, settlesAtStart: this.settles, resolve, reject })
      ),
  });

  record(ids: readonly string[] | undefined): void {
    for (const id of ids ?? []) this.acked.add(id);
  }

  value(): number | undefined {
    return snapshot(this.query).value;
  }
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

type Cmd = fc.AsyncCommand<Record<string, never>, World>;
const cmd = (
  name: string,
  check: (world: World) => boolean,
  run: (world: World) => Promise<void> | void
): Cmd => ({
  check: () => true,
  async run(_model, world) {
    if (!check(world)) return;
    await run(world);
    await flush();
  },
  toString: () => name,
});

const commands = [
  fc.constant(
    cmd(
      'write',
      () => true,
      (w) => {
        w.server += 1;
        w.query.invalidate();
      }
    )
  ),
  fc.constant(
    cmd(
      'mutate',
      () => true,
      (w) => {
        w.server += 10;
        const id = `m${(w.mutations += 1)}`;
        w.requested.add(id);
        void w.query.refresh({ mutationIds: [id] }).catch(() => {});
      }
    )
  ),
  fc.constant(
    cmd(
      'settle',
      () => true,
      (w) => {
        // A mutation handler writes its result through, without a fetch.
        w.server += 100;
        w.settles += 1;
        w.query.settle(w.server);
      }
    )
  ),
  fc.constant(
    cmd(
      'observe',
      (w) => w.observer === undefined,
      (w) => {
        w.observer = w.scope.child('observer');
        observe(w.query, () => {}, { scope: w.observer });
      }
    )
  ),
  fc.constant(
    cmd(
      'unobserve',
      (w) => w.observer !== undefined,
      async (w) => {
        await w.observer!.dispose();
        w.observer = undefined;
      }
    )
  ),
  fc.nat(3).map((pick) =>
    cmd(
      `resolve(${pick})`,
      (w) => w.pending.length > 0,
      async (w) => {
        const [fetch] = w.pending.splice(pick % w.pending.length, 1);
        const before = snapshot(w.query).revision;
        const shownBefore = w.value();
        fetch!.resolve(fetch!.value);
        await flush();
        const current = w.value();
        // Law 1a: a fetch that a settle superseded is discarded: the settled value stays.
        if (w.settles > fetch!.settlesAtStart) {
          if (current !== shownBefore) {
            throw new Error(
              `fetch of ${fetch!.value}, superseded by a settle, replaced ${shownBefore} with ${current}`
            );
          }
          return;
        }
        // Law 1b: otherwise a resolved fetch is shown, unless a newer value already committed.
        if (current !== fetch!.value && !(current !== undefined && current > fetch!.value)) {
          throw new Error(
            `fetch of ${fetch!.value} resolved but the query shows ${current} (revision ${before})`
          );
        }
      }
    )
  ),
  fc.constant(
    cmd(
      'settleDuringFetch',
      (w) => w.pending.length > 0,
      async (w) => {
        // A write-through settle lands while a fetch is out; then that fetch resolves.
        const [fetch] = w.pending.splice(0, 1);
        w.server += 100;
        w.settles += 1;
        w.query.settle(w.server);
        await flush();
        const shownBefore = w.value();
        fetch!.resolve(fetch!.value);
        await flush();
        if (w.value() !== shownBefore) {
          throw new Error(
            `fetch of ${fetch!.value}, superseded by a settle, replaced ${shownBefore} with ${w.value()}`
          );
        }
      }
    )
  ),
  fc.nat(3).map((pick) =>
    cmd(
      `fail(${pick})`,
      (w) => w.pending.length > 0,
      (w) => {
        const [fetch] = w.pending.splice(pick % w.pending.length, 1);
        fetch!.reject(new Error('fetch failed'));
      }
    )
  ),
  fc.constant(
    cmd(
      'tick',
      () => true,
      (w) => w.clock.advanceBy(1)
    )
  ),
];

async function quiesce(world: World): Promise<void> {
  // A new observer arrives (a failed query retries only for a new observer, a poke or a refresh).
  await world.observer?.dispose();
  world.observer = world.scope.child('observer');
  observe(world.query, () => {}, { scope: world.observer });
  for (let round = 0; round < 50; round += 1) {
    await world.clock.advanceBy(1);
    await flush();
    const fetch = world.pending.shift();
    if (fetch) fetch.resolve(fetch.value);
    await flush();
    if (world.pending.length === 0 && round > 3) {
      await world.clock.advanceBy(1);
      await flush();
      if (world.pending.length === 0) return;
    }
  }
  throw new Error('no quiescence within 50 rounds');
}

describe('query laws (model-based)', () => {
  it('shows completed fetches, converges, and delivers every acknowledgement', async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 30, size: '+1' }), async (cmds) => {
        const world = new World();
        try {
          await fc.asyncModelRun(() => ({ model: {}, real: world }), cmds);
          await quiesce(world);
          const current = snapshot(world.query);
          if (current.value !== world.server || current.status !== 'live') {
            throw new Error(
              `quiescent query shows ${current.value} (${current.status}); server has ${world.server}`
            );
          }
          const missing = [...world.requested].filter((id) => !world.acked.has(id));
          if (missing.length > 0) throw new Error(`acknowledgements never delivered: ${missing}`);
        } finally {
          await world.scope.dispose();
        }
      })
    );
  });
});
