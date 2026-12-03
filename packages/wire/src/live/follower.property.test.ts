import { noopLogger } from '@emdash/shared/logger';
import type { Clock, SleepOptions } from '@emdash/shared/scheduling';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import type { LiveLogSnapshotData, LiveSnapshot, LiveUpdate } from '../api/channel';
import { WireError } from '../api/protocol';
import { LiveFollower } from './follower';
import { LiveLogSource } from './log';

/**
 * Laws of a live follower (LiveFollower with an appending materializer) fed by a
 * real LiveLogSource over one in-order channel, as ReplicaLog uses it:
 *
 * 1. Safety: once seeded, what the client shows is a text the source actually had.
 * 2. Convergence: for every sequence of source output, losses (signalled by a gap or a late
 *    reattach notice), snapshot answers and failures, reseeds and retry timers, driving the
 *    system to quiescence (deliver everything, answer every request, fire every timer; one more
 *    update if the owner's first snapshot failed) leaves the client showing the source's text,
 *    ready, not stale, with every refresh() resolved.
 * 3. No needless refetch: the client asks for at most one snapshot per loss, failure, reseed
 *    or refresh, beyond its owner's first one; one more for a reattach notice that trails the
 *    frames in flight, since the next update can reveal that loss first and the trailing notice
 *    then re-arms a refetch for the same loss (designed: a gap frame carries no cursor). In
 *    particular it never refetches while nothing is lost.
 *
 * Re-entrancy is modelled too: `echo` makes the client write to the source from its onApplied
 * hook, with the update delivered in the same turn, and `refreshThenWrite` does the same from a
 * caller resuming from `await refresh()` (both happen with in-process transports).
 *
 * Not covered: the real materializers. The follower is driven with an appending stand-in, so a
 * mistake in the log materializer's byte-offset arithmetic or in the live-state patch materializer
 * passes; so does a change to the refusal backoff (guarded by the refusal fuzz test).
 *
 * Guards:
 * - 2084f58f4b converge live follower resync under continuous updates (refetch loop never ended)
 * - 83bb29806b drain updates held during resync until none remain (refresh resolved one behind)
 * - 4d2b412cc4 never strand an update held at the end of a resync (fresh but missing a change)
 * - 60e2c8ef74 never let a holding follower stop; honour re-arms during a refetch
 * - ca22c06d05 hold live updates that arrive before the first seed (needless refetch on open)
 * - ce63bf0788 resync a replica whose own first snapshot failed (stayed unseeded)
 *
 * Model actions -> code: emit = LiveLogSource.append; deliver = applyUpdate / invalidate (gap or
 * reattach notice) / settle a snapshot promise (owner: seed or seedFailed; follower: refetch);
 * lose = drop the first queued update, gap in its place (serve's outbound drop); loseLate = drop
 * it, notice after everything in flight (a reconnect's reattach); answer = snapshot() taken now,
 * queued in the same lane; overtake = an update queued right after an answer reaches the client first;
 * fail = DISCONNECTED; reseed = LiveLogSource.reseed() then append;
 * timer = the follower's retry sleep ends; refresh = LiveFollower.refresh();
 * refreshThenWrite / echo = re-entrant writes, see above.
 */

type Request = {
  owner: boolean;
  resolve: (snapshot: LiveSnapshot<LiveLogSnapshotData>) => void;
  reject: (error: unknown) => void;
};

type Item =
  | { kind: 'update'; update: LiveUpdate }
  | { kind: 'gap' }
  | { kind: 'answer'; request: Request; snapshot: LiveSnapshot<LiveLogSnapshotData> }
  | { kind: 'failure'; request: Request };

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class World {
  readonly source = new LiveLogSource({ generation: 1 });
  readonly channel: Item[] = [];
  readonly requests: Request[] = [];
  readonly sleeps: Array<() => void> = [];
  readonly history = new Set<string>(['']);
  readonly refreshes: Array<{ settled: boolean; failed: boolean }> = [];
  shown = '';
  seeded = false;
  ownerFailed = false;
  /** Refetches the follower may make: one per loss, failure, reseed or refresh (two for a late
   * reattach notice, which may trail a gap the next update already revealed). */
  allowance = 0;
  /** The next appended chunk the client shows writes to the source re-entrantly. */
  echo = false;
  followerRequests = 0;
  private chunk = 0;
  readonly client: LiveFollower<LiveLogSnapshotData>;

  constructor() {
    const clock: Clock = {
      now: () => 0,
      schedule: () => ({ active: false, dispose() {} }),
      sleep: (_delay: number, options?: SleepOptions) =>
        new Promise<void>((resolve, reject) => {
          const wake = (): void => resolve();
          this.sleeps.push(wake);
          options?.signal?.addEventListener('abort', () => {
            const index = this.sleeps.indexOf(wake);
            if (index >= 0) this.sleeps.splice(index, 1);
            reject(options.signal?.reason);
          });
        }),
    };
    this.source.subscribe((update) => this.channel.push({ kind: 'update', update }));
    this.client = new LiveFollower<LiveLogSnapshotData>(
      () => {
        this.followerRequests += 1;
        return this.request(false);
      },
      {
        seed: (snapshot) => {
          // Any seed counts, the owner's or a resync's: a follower that recovered from a failed
          // first snapshot gets the same safety checks and refresh commands.
          this.seeded = true;
          this.shown = snapshot.data.text;
        },
        apply: (update) => {
          this.shown += (update.delta as { chunk: string }).chunk;
          return { ok: true };
        },
      },
      {
        label: 'property',
        onResyncFailed: () => ({ kind: 'retry', delayMs: 1 }),
        clock,
        logger: noopLogger,
        onApplied: () => {
          if (!this.echo) return;
          this.echo = false;
          this.writeThrough();
        },
      }
    );
    this.request(true).then(
      (snapshot) => this.client.seed(snapshot),
      () => this.client.seedFailed()
    );
  }

  request(owner: boolean): Promise<LiveSnapshot<LiveLogSnapshotData>> {
    return new Promise((resolve, reject) => this.requests.push({ owner, resolve, reject }));
  }

  append(): void {
    this.chunk += 1;
    this.source.append(String.fromCharCode(97 + (this.chunk % 26)));
    this.history.add(this.source.snapshot().data.text);
  }

  /** Appends, and delivers the update at once (re-entrantly) when nothing else is in flight. */
  writeThrough(): void {
    const idle = this.channel.length === 0;
    this.append();
    if (idle) deliver(this, this.channel.shift()!);
  }

  check(): void {
    if (this.followerRequests > this.allowance) {
      throw new Error(
        `${this.followerRequests} refetch(es) for ${this.allowance} loss/failure/reseed/refresh`
      );
    }
    if (this.seeded && this.client.isReady() && !this.history.has(this.shown)) {
      throw new Error(`shows ${JSON.stringify(this.shown)}, a text the source never had`);
    }
  }

  async quiesce(): Promise<void> {
    let nudged = false;
    for (let steps = 0; steps < 500; steps += 1) {
      const item = this.channel.shift();
      if (item) deliver(this, item);
      else if (this.requests.length > 0) answer(this);
      else if (this.sleeps.length > 0) this.sleeps.shift()!();
      else if (!this.client.isReady() && !nudged) {
        // A failed first snapshot is healed by the next update.
        nudged = true;
        this.append();
      } else return;
      await flush();
      this.check();
    }
    throw new Error('no quiescence within 500 steps');
  }
}

function deliver(world: World, item: Item): void {
  if (item.kind === 'update') world.client.applyUpdate(item.update);
  else if (item.kind === 'gap') world.client.invalidate();
  else if (item.kind === 'answer') item.request.resolve(item.snapshot);
  else item.request.reject(new WireError('DISCONNECTED', 'lost'));
}

/** A snapshot answer immediately followed by an update: the pair an overtake may swap. */
function overtaking(world: World): number | undefined {
  const index = world.channel.findIndex(
    (item, at) => item.kind === 'answer' && world.channel[at + 1]?.kind === 'update'
  );
  return index < 0 ? undefined : index;
}

function answer(world: World): void {
  const request = world.requests.shift()!;
  world.channel.push({ kind: 'answer', request, snapshot: world.source.snapshot() });
}

type Model = Record<string, never>;
type Cmd = fc.AsyncCommand<Model, World>;

const command = (
  name: string,
  canRun: (world: World) => boolean,
  run: (world: World) => void
): Cmd => ({
  check: () => true,
  async run(_model, world) {
    if (!canRun(world)) return;
    run(world);
    await flush();
    world.check();
  },
  toString: () => name,
});

const commands = [
  fc.constant(
    command(
      'emit',
      () => true,
      (world) => world.append()
    )
  ),
  fc.constant(
    command(
      'deliver',
      (world) => world.channel.length > 0,
      (world) => deliver(world, world.channel.shift()!)
    )
  ),
  fc.constant(
    command(
      'lose',
      (world) => world.channel.some((item) => item.kind === 'update'),
      (world) => {
        world.allowance += 1;
        const index = world.channel.findIndex((item) => item.kind === 'update');
        if (world.channel[index - 1]?.kind === 'gap') world.channel.splice(index, 1);
        else world.channel.splice(index, 1, { kind: 'gap' });
      }
    )
  ),
  fc.constant(
    command(
      'loseLate',
      (world) => world.channel.some((item) => item.kind === 'update'),
      (world) => {
        world.allowance += 2;
        const index = world.channel.findIndex((item) => item.kind === 'update');
        world.channel.splice(index, 1);
        world.channel.push({ kind: 'gap' });
      }
    )
  ),
  fc.constant(command('answer', (world) => world.requests.length > 0, answer)),
  fc.constant(
    command(
      'overtake',
      (world) => overtaking(world) !== undefined,
      (world) => {
        // An update overtakes the snapshot answer just ahead of it (answers and updates
        // travelling on different lanes or hops). It never jumps a gap frame, so it cannot make
        // one loss be seen twice, and it earns no extra refetch.
        const index = overtaking(world)!;
        const [answered, update] = world.channel.splice(index, 2);
        world.channel.splice(index, 0, update!, answered!);
      }
    )
  ),
  fc.constant(
    command(
      'fail',
      (world) => world.requests.length > 0,
      (world) => {
        world.allowance += 1;
        const request = world.requests.shift()!;
        if (request.owner) world.ownerFailed = true;
        world.channel.push({ kind: 'failure', request });
      }
    )
  ),
  fc.constant(
    command(
      'reseed',
      () => true,
      (world) => {
        world.allowance += 1;
        world.source.reseed();
        world.history.add('');
        world.append();
      }
    )
  ),
  fc.constant(
    command(
      'timer',
      (world) => world.sleeps.length > 0,
      (world) => world.sleeps.shift()!()
    )
  ),
  fc.constant(
    command(
      'refresh',
      () => true,
      (world) => {
        world.allowance += 1;
        const entry = { settled: false, failed: false };
        world.refreshes.push(entry);
        world.client.refresh().then(
          () => (entry.settled = true),
          () => ((entry.settled = true), (entry.failed = true))
        );
      }
    )
  ),
  fc.constant(
    command(
      'refreshThenWrite',
      () => true,
      (world) => {
        // A caller resuming from `await refresh()` changes the source in the same turn.
        world.allowance += 1;
        const entry = { settled: false, failed: false };
        world.refreshes.push(entry);
        world.client.refresh().then(
          () => {
            entry.settled = true;
            world.writeThrough();
          },
          () => ((entry.settled = true), (entry.failed = true))
        );
      }
    )
  ),
  fc.constant(
    command(
      'echo',
      () => true,
      (world) => {
        // The next chunk the client shows makes it write to the source re-entrantly.
        world.echo = true;
      }
    )
  ),
];

function lawsHold(arbitraries: Array<fc.Arbitrary<Cmd>>, maxCommands: number) {
  return fc.asyncProperty(fc.commands(arbitraries, { maxCommands, size: '+1' }), async (cmds) => {
    const world = new World();
    await flush();
    try {
      await fc.asyncModelRun(() => ({ model: {}, real: world }), cmds);
      await world.quiesce();
      const expected = world.source.snapshot().data.text;
      if (world.shown !== expected) {
        throw new Error(`shows ${JSON.stringify(world.shown)}, source has ${expected}`);
      }
      if (!world.client.isReady() || world.client.stale) {
        throw new Error(`ready ${world.client.isReady()}, stale ${world.client.stale}`);
      }
      if (world.refreshes.some((entry) => !entry.settled || entry.failed)) {
        throw new Error('a refresh() did not resolve');
      }
    } finally {
      world.client.dispose();
    }
  });
}

/** The commands that reach the follower re-entrantly, with just enough around them. */
const reentrant = new Set(['emit', 'deliver', 'answer', 'overtake', 'echo', 'refreshThenWrite']);

describe('live follower laws (model-based)', () => {
  it('stays safe, converges at quiescence, and refetches only when something was lost', async () => {
    await fc.assert(lawsHold(commands, 30));
  });

  it('the same, focused on re-entrant writes during a replay or a refresh', async () => {
    const focused = commands.filter((arbitrary) =>
      fc.sample(arbitrary, 1).every((cmd) => reentrant.has(cmd.toString()))
    );
    await fc.assert(lawsHold(focused, 14));
  });
});
