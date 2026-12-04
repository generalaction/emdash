/**
 * Model-based property of `createResourceCache`, for every interleaving of acquiring and releasing
 * leases on a few keys with creations that finish, fail or are still running, with and without
 * `cancelPendingOnRelease`:
 * - a key never has two live resources;
 * - a lease that became ready holds a resource that stays live until the lease is released;
 * - with `cancelPendingOnRelease`, releasing the last lease of a key whose resource is still being
 *   created cancels that creation at once (its scope is aborted);
 * - once every lease is released and every creation has settled, no resource is live,
 *   and disposing the cache leaves nothing behind.
 *
 * Guards (each fails with the defect put back):
 * - 431fd4ced8 (#3100) releasing the last lease of a resource still being created (a file watcher)
 *   let the creation run on instead of cancelling it
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PendingLease } from '../lifecycle';
import { createResourceCache, type ResourceCache } from './resource-cache';
import type { Scope } from './scope';

const KEYS = ['a', 'b'];

type Resource = { key: string; id: number; live: boolean };
type Creation = {
  key: string;
  scope: Scope;
  resolve: () => void;
  reject: () => void;
  settled: boolean;
};
type Held = { key: string; lease: PendingLease<Resource>; value?: Resource; released: boolean };

type Real = {
  cache: ResourceCache<string, Resource>;
  creations: Creation[];
  resources: Resource[];
  leases: Held[];
  cancelPending: boolean;
};
/** The number of open leases. */
type Model = { leases: number };

/** Let promise chains inside the cache run to completion. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

function checkInvariants(real: Real): void {
  for (const key of KEYS) {
    expect(real.resources.filter((r) => r.key === key && r.live).length).toBeLessThanOrEqual(1);
  }
  for (const held of real.leases) {
    if (held.value && !held.released) expect(held.value.live).toBe(true);
  }
}

class Acquire implements fc.AsyncCommand<Model, Real> {
  constructor(readonly key: string) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const lease = real.cache.acquire(this.key);
    const held: Held = { key: this.key, lease, released: false };
    real.leases.push(held);
    lease.ready().then(
      (value) => {
        held.value = value;
      },
      () => {}
    );
    model.leases += 1;
    await settle();
    checkInvariants(real);
  }
  toString = () => `acquire(${this.key})`;
}

class Release implements fc.AsyncCommand<Model, Real> {
  constructor(readonly pick: number) {}
  check = (model: Readonly<Model>) => model.leases > 0;
  async run(model: Model, real: Real) {
    // The model counts open leases: a release it allows always has one to release.
    const open = real.leases.filter((held) => !held.released);
    expect(open.length).toBe(model.leases);
    const held = open[this.pick % open.length];
    model.leases -= 1;
    held.released = true;
    await held.lease.release();
    if (real.cancelPending && !real.leases.some((h) => h.key === held.key && !h.released)) {
      // No lease wants this key any more: a creation still running for it is cancelled.
      for (const creation of real.creations) {
        if (creation.key === held.key && !creation.settled) {
          expect(creation.scope.signal.aborted).toBe(true);
        }
      }
    }
    await settle();
    checkInvariants(real);
  }
  toString = () => `release(#${this.pick})`;
}

class Finish implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly key: string,
    readonly fails: boolean
  ) {}
  check = () => true;
  async run(_model: Model, real: Real) {
    const creation = real.creations.find((c) => c.key === this.key && !c.settled);
    if (!creation) return;
    creation.settled = true;
    if (this.fails) creation.reject();
    else creation.resolve();
    await settle();
    checkInvariants(real);
  }
  toString = () => `${this.fails ? 'fail' : 'finish'}(${this.key})`;
}

const key = fc.constantFrom(...KEYS);
const commands = [
  key.map((k) => new Acquire(k)),
  fc.nat(7).map((i) => new Release(i)),
  fc.tuple(key, fc.boolean()).map(([k, f]) => new Finish(k, f)),
];

/** The slow-property timeout from the testing workflow: it scales with the run count. */
const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('resource cache', () => {
  it.each([false, true])(
    'never keeps or doubles a resource (cancelPendingOnRelease: %s)',
    { timeout: TIMEOUT },
    async (cancelPending) => {
      await fc.assert(
        fc.asyncProperty(fc.commands(commands, { maxCommands: 14 }), async (cmds) => {
          let next = 0;
          const real: Real = {
            cache: undefined as unknown as ResourceCache<string, Resource>,
            creations: [],
            resources: [],
            leases: [],
            cancelPending,
          };
          real.cache = createResourceCache<string, Resource>({
            key: (k) => k,
            cancelPendingOnRelease: cancelPending,
            create: (k, scope) =>
              new Promise<Resource>((resolve, reject) => {
                const creation: Creation = {
                  key: k,
                  scope,
                  settled: false,
                  resolve: () => {
                    const resource = { key: k, id: next++, live: true };
                    real.resources.push(resource);
                    scope.add(() => {
                      resource.live = false;
                    });
                    resolve(resource);
                  },
                  reject: () => reject(new Error('create failed')),
                };
                scope.signal.addEventListener('abort', () => {
                  creation.settled = true;
                  reject(scope.signal.reason);
                });
                real.creations.push(creation);
              }),
          });
          await fc.asyncModelRun(() => ({ model: { leases: 0 }, real }), cmds);

          // Release everything, let every creation finish, and nothing may stay live.
          for (const held of real.leases) {
            held.released = true;
            await held.lease.release();
          }
          for (const creation of real.creations) {
            if (creation.settled) continue;
            creation.settled = true;
            creation.resolve();
          }
          await settle();
          expect(real.resources.filter((r) => r.live)).toEqual([]);
          await real.cache.dispose();
          expect(real.resources.filter((r) => r.live)).toEqual([]);
        }),
        { interruptAfterTimeLimit: 0.8 * TIMEOUT, markInterruptAsFailure: true }
      );
    }
  );
});
