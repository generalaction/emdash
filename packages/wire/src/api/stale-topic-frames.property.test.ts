import type { Unsubscribe } from '@emdash/shared';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import type { LiveUpdate } from './channel';
import { connect } from './connect';
import type { WireMessage, WireTransport } from './protocol';

/**
 * Law: a topic frame reaches exactly the subscribers it belongs to. The server stamps update
 * frames with the id of the attach request that created its attachment; a later attach of the same
 * topic on the connection supersedes it, and a detach or cancel ends it. For every sequence of
 * subscribers attaching, aborting a pending attach and detaching, attach results arriving, and the
 * server sending frames stamped with any id it was ever given (late frames of ended attachments
 * included), with an id this connection never used (another connection's attachment), or with no
 * id (old peers): a frame stamped X is delivered to every currently subscribed
 * subscriber when X is the topic's live attachment, and to nobody otherwise; an unsubscribed,
 * aborted or rejected subscriber never receives anything again.
 *
 * Not covered: the server side and reconnects. `serve()` no longer stamping attach ids on its
 * frames passes (frames here are stamped by the test), as do `topic-gap` and `topic-error` frames.
 *
 * Guards:
 * - 65f0d06603 ignore topic frames from an attachment the client already left (a frame in flight
 *   for a closed attachment was applied to a newer one)
 * - 2e94c827f4 use attach identities for stale topic frames (a denylist of abandoned ids let a
 *   frame of an attachment this connection never made through)
 * - 9d492e622b cancel pending live attachments (an aborted attach kept its subscription)
 */
const TOPIC = 'T';
const SUBSCRIBERS = 3;

type Subscriber = {
  state: 'idle' | 'subscribed' | 'gone';
  abort?: AbortController;
  detach?: Unsubscribe;
  received: number[];
};

class World {
  readonly listeners = new Set<(message: WireMessage) => void>();
  readonly posted: WireMessage[] = [];
  /** Attach requests not answered yet, oldest first. */
  readonly unanswered: string[] = [];
  /** Every attach id the server was ever given. */
  readonly ids: string[] = [];
  /** The server's live attachment of the topic. */
  live: string | undefined;
  readonly subscribers: Subscriber[] = Array.from({ length: SUBSCRIBERS }, () => ({
    state: 'idle' as const,
    received: [],
  }));
  frames = 0;
  readonly transport: WireTransport = {
    post: (message) => {
      this.posted.push(message);
      if (message.kind === 'attach') {
        this.ids.push(message.id);
        this.unanswered.push(message.id);
        this.live = message.id;
      } else if (message.kind === 'cancel') {
        const index = this.unanswered.indexOf(message.id);
        if (index >= 0) this.unanswered.splice(index, 1);
        if (this.live === message.id) this.live = undefined;
      } else if (message.kind === 'detach') {
        if (message.attachId === undefined || message.attachId === this.live) this.live = undefined;
      }
    },
    onMessage: (cb) => (this.listeners.add(cb), () => this.listeners.delete(cb)),
    onDisconnect: () => () => {},
  };
  readonly connection = connect(this.transport, { callTimeoutMs: 0 });

  send(message: WireMessage): void {
    for (const listener of [...this.listeners]) listener(message);
  }

  /** The server sends an update frame stamped with `id` (undefined: an old peer's frame). */
  frame(id: string | undefined): void {
    const number = (this.frames += 1);
    const expected = this.subscribers.map(
      (subscriber) => subscriber.state === 'subscribed' && (id === undefined || id === this.live)
    );
    const before = this.subscribers.map((subscriber) => subscriber.received.length);
    this.send({
      kind: 'update',
      topic: TOPIC,
      ...(id === undefined ? {} : { attachId: id }),
      update: { n: number } as unknown as LiveUpdate,
    });
    this.subscribers.forEach((subscriber, index) => {
      const got = subscriber.received.length > before[index]!;
      if (got !== expected[index]) {
        const stamp = id === undefined ? 'unstamped' : id === this.live ? 'live' : 'stale';
        throw new Error(
          `subscriber ${index} (${subscriber.state}) ${got ? 'received' : 'missed'} a ${stamp} frame`
        );
      }
    });
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type Cmd = fc.AsyncCommand<Record<string, never>, World>;
const cmd = (name: string, run: (world: World) => void | Promise<void>): Cmd => ({
  check: () => true,
  async run(_model, world) {
    await run(world);
    await flush();
  },
  toString: () => name,
});

const who = fc.nat(SUBSCRIBERS - 1);
const commands = [
  who.map((index) =>
    cmd(`attach(${index})`, (world) => {
      const subscriber = world.subscribers[index]!;
      if (subscriber.state !== 'idle') return;
      subscriber.state = 'subscribed';
      subscriber.abort = new AbortController();
      world.connection
        .attach(
          TOPIC,
          (update) => subscriber.received.push((update as unknown as { n: number }).n),
          {
            signal: subscriber.abort.signal,
          }
        )
        .then(
          (detach) => {
            if (subscriber.state === 'subscribed') subscriber.detach = detach;
            else detach();
          },
          () => (subscriber.state = 'gone')
        );
    })
  ),
  who.map((index) =>
    cmd(`abort(${index})`, (world) => {
      const subscriber = world.subscribers[index]!;
      if (subscriber.state !== 'subscribed' || subscriber.detach) return;
      subscriber.state = 'gone';
      subscriber.abort?.abort();
    })
  ),
  who.map((index) =>
    cmd(`detach(${index})`, (world) => {
      const subscriber = world.subscribers[index]!;
      if (!subscriber.detach) return;
      subscriber.state = 'gone';
      subscriber.detach();
    })
  ),
  fc.constant(
    cmd('answer', (world) => {
      const id = world.unanswered.shift();
      if (id !== undefined) world.send({ kind: 'result', id, ok: true, value: undefined });
    })
  ),
  fc.nat(5).map((pick) =>
    cmd(`frame(${pick})`, (world) => {
      // Any id the server was ever given, or none.
      world.frame(pick < world.ids.length ? world.ids[world.ids.length - 1 - pick] : undefined);
    })
  ),
  fc.constant(cmd('frame(live)', (world) => world.frame(world.live))),
  // A frame stamped with an attachment this connection never made (another connection's on the
  // same transport, or a shared server attachment): it belongs to nobody here.
  fc.constant(cmd('frame(foreign)', (world) => world.frame(`foreign-${world.frames}`))),
];

describe('stale topic frames (model-based)', () => {
  it('a frame reaches exactly the subscribers of the live attachment', async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 30, size: 'large' }), async (cmds) => {
        const world = new World();
        try {
          await fc.asyncModelRun(() => ({ model: {}, real: world }), cmds);
        } finally {
          world.connection.dispose();
        }
      })
    );
  });
});
