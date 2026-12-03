import { createManualClock } from '@emdash/shared/testing';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { connect } from './connect';
import type { WireError, WireMessage, WireTransport } from './protocol';

/**
 * Laws of a connection's calls over a reconnect-capable transport, model-based over calls (with
 * and without deadlines), the transport going down and up, aborts, clock steps, replies, terminal
 * failure and dispose:
 *
 * 1. Delivery evidence: a call that fails carries `delivery: 'not-sent'` exactly when its request
 *    never reached the transport. Callers rely on it to restore a draft only when the message
 *    certainly did not arrive (a failure after sending may still have been acted on).
 * 2. Exactly one settlement: every call settles once, with the value the peer replied when it
 *    resolves, and by `dispose()` every call has settled.
 *
 * Not covered: attach and snapshot requests, blobs and uploads. Dropping `delivery: 'not-sent'`
 * from a failed attach or snapshot request passes; only procedure calls are made.
 *
 * Guards:
 * - 9b8ff05ffd restore drafts after definite delivery failures (no not-sent evidence on errors)
 */
type Call = {
  id: string | undefined;
  settled: 'pending' | 'resolved' | 'rejected';
  error?: WireError;
  settlements: number;
  abort: AbortController;
  /** What the peer replied with, and what the caller received. */
  replied?: unknown;
  value?: unknown;
};

class World {
  readonly clock = createManualClock();
  readonly listeners = {
    message: new Set<(message: WireMessage) => void>(),
    disconnect: new Set<() => void>(),
    reconnect: new Set<() => void>(),
    terminal: new Set<(error: unknown) => void>(),
  };
  up = true;
  readonly posted = new Set<string>();
  readonly calls: Call[] = [];
  readonly transport: WireTransport = {
    post: (message) => {
      if (!this.up) throw new Error('transport down');
      if (message.kind === 'call') this.posted.add(message.id);
    },
    onMessage: (cb) => (this.listeners.message.add(cb), () => this.listeners.message.delete(cb)),
    onDisconnect: (cb) => (
      this.listeners.disconnect.add(cb),
      () => this.listeners.disconnect.delete(cb)
    ),
    onReconnect: (cb) => (
      this.listeners.reconnect.add(cb),
      () => this.listeners.reconnect.delete(cb)
    ),
    onTerminalFailure: (cb) => (
      this.listeners.terminal.add(cb),
      () => this.listeners.terminal.delete(cb)
    ),
  };
  readonly connection = connect(this.transport, { clock: this.clock, maxHeldCalls: 2 });
  /** Call ids in the order the client issued them, read from what reached the transport. */
  private issued = 0;

  call(timeoutMs: number | undefined): void {
    const entry: Call = {
      id: undefined,
      settled: 'pending',
      settlements: 0,
      abort: new AbortController(),
    };
    const before = new Set(this.posted);
    this.issued += 1;
    this.calls.push(entry);
    void this.connection
      .call(`p${this.issued}`, {}, { signal: entry.abort.signal, timeoutMs })
      .then(
        (value) => {
          entry.settlements += 1;
          entry.settled = 'resolved';
          entry.value = value;
        },
        (error: WireError) => {
          entry.settlements += 1;
          entry.settled = 'rejected';
          entry.error = error;
        }
      );
    for (const id of this.posted) if (!before.has(id)) entry.id = id;
  }

  /** The request id of a call: known once posted; held calls are posted on reconnect. */
  resolveIds(): void {
    const known = new Set(this.calls.map((call) => call.id).filter(Boolean));
    const fresh = [...this.posted].filter((id) => !known.has(id));
    for (const call of this.calls) {
      if (call.id === undefined && fresh.length > 0 && call.settled === 'pending') {
        call.id = fresh.shift();
      }
    }
  }

  check(): void {
    for (const call of this.calls) {
      if (call.settlements > 1) throw new Error('a call settled twice');
      if (
        call.settled === 'resolved' &&
        JSON.stringify(call.value) !== JSON.stringify(call.replied)
      ) {
        throw new Error(
          `a call resolved with ${JSON.stringify(call.value)}; the peer replied ${JSON.stringify(call.replied)}`
        );
      }
      if (call.settled !== 'rejected') continue;
      const sent = call.id !== undefined && this.posted.has(call.id);
      const notSent = call.error?.delivery === 'not-sent';
      if (sent === notSent) {
        throw new Error(
          `${call.error?.code} on a call that was ${sent ? 'sent' : 'never sent'} says delivery ` +
            `${String(call.error?.delivery)}`
        );
      }
    }
  }
}

const flush = async (): Promise<void> => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
};

type Cmd = fc.AsyncCommand<Record<string, never>, World>;
const cmd = (name: string, run: (world: World) => void | Promise<void>): Cmd => ({
  check: () => true,
  async run(_model, world) {
    await run(world);
    await flush();
    world.resolveIds();
    world.check();
  },
  toString: () => name,
});

const commands = [
  fc
    .constantFrom(undefined, 0, 50)
    .map((timeoutMs) => cmd(`call(${String(timeoutMs)})`, (w) => w.call(timeoutMs))),
  // Three calls at once: while the transport is down this overflows the two held-call slots.
  fc.constant(
    cmd('burst', (w) => {
      for (let index = 0; index < 3; index += 1) w.call(undefined);
    })
  ),
  fc.constant(
    cmd('down', (w) => {
      if (!w.up) return;
      w.up = false;
      for (const cb of [...w.listeners.disconnect]) cb();
    })
  ),
  fc.constant(
    cmd('up', (w) => {
      if (w.up) return;
      w.up = true;
      for (const cb of [...w.listeners.reconnect]) cb();
    })
  ),
  fc.nat(4).map((pick) =>
    cmd(`abort(${pick})`, (w) => {
      w.calls[pick % Math.max(1, w.calls.length)]?.abort.abort();
    })
  ),
  fc.nat(4).map((pick) =>
    cmd(`reply(${pick})`, (w) => {
      const call = w.calls.filter((entry) => entry.id && entry.settled === 'pending')[pick];
      if (!call?.id || !w.up) return;
      // Odd picks reply with a value, even picks with an error.
      const message: WireMessage =
        pick % 2 === 1
          ? { kind: 'result', id: call.id, ok: true, value: { reply: call.id } }
          : { kind: 'result', id: call.id, ok: false, code: 'HANDLER_ERROR', message: 'no' };
      if (message.ok) call.replied = message.value;
      for (const cb of [...w.listeners.message]) cb(message);
    })
  ),
  fc.constant(cmd('tick', (w) => w.clock.advanceBy(60))),
  // A call cancelled by its caller at once (held if the transport is down, posted if up).
  fc.constant(
    cmd('callThenAbort', (w) => {
      w.call(undefined);
      w.calls.at(-1)?.abort.abort();
    })
  ),
  // A call that runs out its deadline at once (held if the transport is down, posted if up).
  fc.constant(
    cmd('callThenExpire', async (w) => {
      w.call(50);
      await w.clock.advanceBy(60);
    })
  ),
  fc.constant(
    cmd('terminal', (w) => {
      w.up = false;
      for (const cb of [...w.listeners.terminal]) cb(new Error('gave up'));
    })
  ),
];

describe('connection delivery evidence (model-based)', () => {
  it("'not-sent' exactly when the request never reached the transport; one settlement each", async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 25 }), async (cmds) => {
        const world = new World();
        await fc.asyncModelRun(() => ({ model: {}, real: world }), cmds);
        world.connection.dispose();
        await flush();
        world.resolveIds();
        world.check();
        const pending = world.calls.filter((call) => call.settled === 'pending');
        if (pending.length > 0)
          throw new Error(`${pending.length} call(s) still pending after dispose`);
      })
    );
  });
});
