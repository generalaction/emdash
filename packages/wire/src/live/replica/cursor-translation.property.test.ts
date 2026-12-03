import fc from 'fast-check';
import { describe, it } from 'vitest';
import type { LiveUpdate } from '../../api/channel';
import type { LiveClientHandle } from '../../api/client';
import { resyncMarkStale } from '../follower';
import { LiveStateSource } from '../state';
import { ReplicaState } from './state';

/**
 * Law of a replica's cursor translation: for every sequence of upstream changes, losses with a
 * reattach (resync), explicit refreshes and deliveries, whenever the replica has applied upstream
 * cursor c, `localCursorFor(c)` is exactly the replica's own local cursor, and keeps translating
 * to that local cursor while the replica stays on the same seed, so a forwarded
 * mutation's `settled` (which waits for that local cursor) resolves at once instead of waiting
 * for a cursor ahead of anything the replica will reach.
 *
 * Not covered: cursors from before the latest reseed or from another upstream generation (those
 * translate to the current local cursor by design), and replicas with several states.
 *
 * Guards:
 * - 1fa5ab4d5f translate replica mutation cursors from the latest seed (after a reseed, cursors
 *   were translated against the first seed)
 */
type Model = { n: number };

const flush = async (): Promise<void> => {
  for (let index = 0; index < 4; index += 1) await new Promise((r) => setImmediate(r));
};

class World {
  readonly upstream = new LiveStateSource<Model>({ n: 0 }, 1);
  readonly inFlight: LiveUpdate[] = [];
  push: ((update: LiveUpdate) => void) | undefined;
  reattach: (() => void) | undefined;
  readonly replica: ReplicaState<Model>;
  /** Upstream cursors seen in the current local generation, with the local cursor each maps to. */
  seen: Array<{ upstream: { generation: number; sequence: number }; local: string }> = [];

  constructor() {
    this.upstream.subscribe((update) => this.inFlight.push(update));
    const handle: LiveClientHandle<Model> = {
      topic: 't',
      snapshot: async () => this.upstream.snapshot(),
      attach: async (push, options) => {
        this.push = push;
        this.reattach = options?.onReattach;
        return () => {
          this.push = undefined;
        };
      },
      asLiveSource: () => {
        throw new Error('unused');
      },
    };
    this.replica = new ReplicaState(handle, { onResyncFailed: resyncMarkStale() });
  }

  async check(): Promise<void> {
    const upstream = this.replica.cursor;
    if (!upstream || this.replica.stale) return;
    const local = await this.replica.snapshot();
    const translated = this.replica.localCursorFor(upstream);
    if (translated.generation !== local.generation || translated.sequence !== local.sequence) {
      throw new Error(
        `upstream ${upstream.generation}:${upstream.sequence} translates to ` +
          `${translated.generation}:${translated.sequence}, replica is at ` +
          `${local.generation}:${local.sequence}`
      );
    }
    // Earlier cursors of the same seed keep translating to where the replica was then, not to
    // where it is now (a mutation acknowledged at an earlier cursor settles at that cursor).
    if (this.seen.some((entry) => !entry.local.startsWith(`${local.generation}:`))) this.seen = [];
    this.seen.push({ upstream: { ...upstream }, local: `${local.generation}:${local.sequence}` });
    for (const entry of this.seen) {
      const again = this.replica.localCursorFor(entry.upstream);
      if (`${again.generation}:${again.sequence}` !== entry.local) {
        throw new Error(
          `earlier upstream ${entry.upstream.generation}:${entry.upstream.sequence} now translates ` +
            `to ${again.generation}:${again.sequence}, it was ${entry.local}`
        );
      }
    }
  }
}

type Cmd = fc.AsyncCommand<Record<string, never>, World>;
const cmd = (name: string, run: (world: World) => void | Promise<unknown>): Cmd => ({
  check: () => true,
  async run(_model, world) {
    await run(world);
    await flush();
    await world.check();
  },
  toString: () => name,
});

const commands = [
  fc.constant(
    cmd('change', (w) => {
      w.upstream.produce((draft) => void (draft.n += 1));
    })
  ),
  fc.constant(
    cmd('deliver', (w) => {
      const update = w.inFlight.shift();
      if (update) w.push?.(update);
    })
  ),
  fc.constant(
    cmd('loseThenReattach', (w) => {
      // A lost frame: the connection reports a reattach, the replica resyncs (a reseed).
      if (w.inFlight.shift()) w.reattach?.();
    })
  ),
  fc.constant(cmd('refresh', (w) => w.replica.refresh().catch(() => {}))),
];

describe('replica cursor translation (model-based)', () => {
  it('translates an applied upstream cursor to the replica own cursor, across reseeds', async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 20 }), async (cmds) => {
        const world = new World();
        await world.replica.ready;
        try {
          await fc.asyncModelRun(() => ({ model: {}, real: world }), cmds);
        } finally {
          await world.replica.dispose();
        }
      })
    );
  });
});
