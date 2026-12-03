/**
 * Property: a session Git credential channel is handed back to the desktop exactly when nothing
 * can use it any more, and never before.
 *
 * For every sequence of operations from {a start request arrives with channel n, that request
 * makes session k hold its channel, that request settles, session k ends, session k's process
 * exits, session k restarts (evict with the channel kept)}:
 *   (safety)   `releaseChannel(n)` is called only when no unsettled start request carries n and
 *              no session holds n;
 *   (once)     each channel is released at most once;
 *   (liveness) once no start request is unsettled, every channel that was handed in and that no
 *              session holds has been released.
 *
 * Guards:
 *   dc99bfd711  channels were not tied to the sessions using them (released while held / never)
 *   a35e1fad38  a channel was released while a start request carrying it was still queued
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { GitCredentialsSessionSpec } from '#primitives/git-credentials/api';
import { SessionGitCredentialChannels } from './session-channels';

const KEYS = ['k1', 'k2'] as const;
const NONCES = ['n1', 'n2', 'n3'] as const;

function spec(nonce: string): GitCredentialsSessionSpec {
  return { mode: 'effective-account', channel: { port: 1, nonce }, hosts: ['github.com'] };
}

type Request = { id: number; nonce: string; settle: () => void; settled: boolean };

class Model {
  readonly requests: Request[] = [];
  /** Session key -> nonce, as the runtime's sessions use them. */
  readonly held = new Map<string, string>();
  readonly handedIn = new Set<string>();
  readonly released: string[] = [];
  readonly violations: string[] = [];
  nextId = 0;

  pending(nonce: string): boolean {
    return this.requests.some((r) => !r.settled && r.nonce === nonce);
  }

  inUse(nonce: string): boolean {
    return this.pending(nonce) || [...this.held.values()].includes(nonce);
  }
}

type Real = { channels: SessionGitCredentialChannels; model: Model };

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

/** Lets pending work settle, then checks the laws (called at the end of every command). */
async function settleAndCheck(r: Real): Promise<void> {
  await flush();
  assertLaws(r.model);
}

class HandIn implements fc.AsyncCommand<Model, Real> {
  constructor(readonly nonce: string) {}
  check = (m: Readonly<Model>) => !m.released.includes(this.nonce);
  async run(_m: Model, r: Real) {
    const m = r.model;
    let settle!: () => void;
    const request: Request = {
      id: m.nextId++,
      nonce: this.nonce,
      settle: () => settle(),
      settled: false,
    };
    m.requests.push(request);
    m.handedIn.add(this.nonce);
    void r.channels.handIn(
      spec(this.nonce),
      () => new Promise<void>((resolve) => (settle = resolve))
    );
    await settleAndCheck(r);
  }
  toString = () => `handIn(${this.nonce})`;
}

class Hold implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly pick: number,
    readonly key: string
  ) {}
  check = (m: Readonly<Model>) => m.requests.some((r) => !r.settled);
  async run(_m: Model, r: Real) {
    const m = r.model;
    const open = m.requests.filter((q) => !q.settled);
    const request = open[this.pick % open.length]!;
    m.held.set(this.key, request.nonce);
    await r.channels.hold(this.key, spec(request.nonce));
    await settleAndCheck(r);
  }
  toString = () => `hold(#${this.pick}, ${this.key})`;
}

class Settle implements fc.AsyncCommand<Model, Real> {
  constructor(readonly pick: number) {}
  check = (m: Readonly<Model>) => m.requests.some((r) => !r.settled);
  async run(_m: Model, r: Real) {
    const open = r.model.requests.filter((q) => !q.settled);
    const request = open[this.pick % open.length]!;
    request.settled = true;
    request.settle();
    await settleAndCheck(r);
  }
  toString = () => `settle(#${this.pick})`;
}

class Release implements fc.AsyncCommand<Model, Real> {
  constructor(readonly key: string) {}
  check = () => true;
  async run(_m: Model, r: Real) {
    r.model.held.delete(this.key);
    await r.channels.release(this.key);
    await settleAndCheck(r);
  }
  toString = () => `release(${this.key})`;
}

class ReleaseExited implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly key: string,
    readonly nonce: string
  ) {}
  check = () => true;
  async run(_m: Model, r: Real) {
    // The exit of a process that ran with `nonce`: only ends the hold if it is still that one.
    if (r.model.held.get(this.key) === this.nonce) r.model.held.delete(this.key);
    await r.channels.releaseExited(this.key, spec(this.nonce));
    await settleAndCheck(r);
  }
  toString = () => `releaseExited(${this.key}, ${this.nonce})`;
}

class KeepThrough implements fc.AsyncCommand<Model, Real> {
  constructor(readonly key: string) {}
  check = () => true;
  async run(_m: Model, r: Real) {
    // A restart's eviction releases the key's channel inside; keepThrough must shield it.
    await r.channels.keepThrough(this.key, () => r.channels.release(this.key));
    await settleAndCheck(r);
  }
  toString = () => `keepThrough(${this.key})`;
}

function assertLaws(m: Model): void {
  expect(m.violations).toEqual([]);
  for (const nonce of NONCES) {
    expect(
      m.released.filter((n) => n === nonce).length,
      `${nonce} released twice`
    ).toBeLessThanOrEqual(1);
  }
  if (m.requests.every((r) => r.settled)) {
    for (const nonce of m.handedIn) {
      if (!m.inUse(nonce)) expect(m.released, `${nonce} never released`).toContain(nonce);
    }
  }
}

const key = fc.constantFrom(...KEYS);
const nonce = fc.constantFrom(...NONCES);
const commands = fc.commands(
  [
    nonce.map((n) => new HandIn(n)),
    fc.tuple(fc.nat(), key).map(([p, k]) => new Hold(p, k)),
    fc.nat().map((p) => new Settle(p)),
    key.map((k) => new Release(k)),
    fc.tuple(key, nonce).map(([k, n]) => new ReleaseExited(k, n)),
    key.map((k) => new KeepThrough(k)),
  ],
  { maxCommands: 30 }
);

describe('SessionGitCredentialChannels (property)', () => {
  it('releases a channel exactly when nothing can use it', async () => {
    await fc.assert(
      fc.asyncProperty(commands, async (cmds) => {
        const model = new Model();
        const channels = new SessionGitCredentialChannels(async (n) => {
          if (model.inUse(n)) model.violations.push(`released ${n} while in use`);
          model.released.push(n);
        });
        const real: Real = { channels, model };
        await fc.asyncModelRun(() => ({ model, real }), cmds);
        // Settle every request: the liveness law must then hold for all channels.
        for (const request of model.requests) {
          if (!request.settled) {
            request.settled = true;
            request.settle();
          }
        }
        await flush();
        assertLaws(model);
      })
    );
  });
});
