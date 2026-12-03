import { PassThrough } from 'node:stream';
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { takeReceivedCopy } from './ownership';
import type { WireMessage, WireTransport } from './protocol';
import { domPortTransport, type DomPortLike } from './transports/dom-port';
import { memoryTransportPair } from './transports/memory';
import { portTransport, type PortLike } from './transports/port';
import { streamTransport } from './transports/stream';

/**
 * Law of live-update ownership at the transport boundary: for every transport (memory, Node
 * port, DOM port, byte stream), every number of listeners on the receiving side and every
 * sequence of update and other frames, no receiver gets an object the sender holds, and a
 * delivered update may be kept by reference
 * (`takeReceivedCopy` succeeds) by a listener exactly when that listener is the only one; with
 * several listeners nobody may keep it, so no reader can change what another one copies.
 *
 * Not covered: ownership past the transport boundary. Removing the revoke in `connect()` for a
 * topic with several subscribers, the follower's revoke when it holds an update, a replica's revoke
 * when it has subscribers, or the job replica's copy passes this property.
 *
 * Guards:
 * - 7c3e0a1120 give each replica its own copy of delivered live updates (receivers shared the
 *   producer's object or one another's)
 * - dfa01b204c keep a live update by reference only for its single immediate reader (a later
 *   reader copied after an earlier one could have changed the object)
 */
type Kind = 'memory' | 'port' | 'dom-port' | 'stream';

/** A pair of ports that structured-clone across, as a real MessageChannel does. */
function fakePorts(): [PortLike, PortLike, DomPortLike, DomPortLike] {
  const listeners = [new Map<string, Set<(event: unknown) => void>>(), new Map()];
  const port = (self: number): PortLike & DomPortLike => {
    const on = (event: string, cb: (event: never) => void): void => {
      const set = listeners[self]!.get(event) ?? new Set();
      set.add(cb as (event: unknown) => void);
      listeners[self]!.set(event, set);
    };
    const off = (event: string, cb: (event: never) => void): void => {
      listeners[self]!.get(event)?.delete(cb as (event: unknown) => void);
    };
    return {
      postMessage(message) {
        const data = structuredClone(message);
        queueMicrotask(() => {
          for (const cb of listeners[1 - self]!.get('message') ?? []) cb({ data });
        });
      },
      on: on as PortLike['on'],
      off: off as PortLike['off'],
      addEventListener: on as DomPortLike['addEventListener'],
      removeEventListener: off as DomPortLike['removeEventListener'],
    };
  };
  const a = port(0);
  const b = port(1);
  return [a, b, a, b];
}

function pair(kind: Kind): [WireTransport, WireTransport] {
  if (kind === 'memory') {
    const transports = memoryTransportPair();
    return [transports.left, transports.right];
  }
  if (kind === 'stream') {
    const a = new PassThrough();
    const b = new PassThrough();
    return [streamTransport(b, a), streamTransport(a, b)];
  }
  const [a, b, domA, domB] = fakePorts();
  return kind === 'port'
    ? [portTransport(a), portTransport(b)]
    : [domPortTransport(domA), domPortTransport(domB)];
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((r) => setImmediate(r));
};

describe('live update ownership at the transport boundary', () => {
  it('only a sole listener may keep a delivered update', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Kind>('memory', 'port', 'dom-port', 'stream'),
        fc.integer({ min: 1, max: 3 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }),
        async (kind, listeners, frames) => {
          const [sender, receiver] = pair(kind);
          const kept: boolean[][] = [];
          const sent = new Set<unknown>();
          let shared = false;
          const unsubscribes = Array.from({ length: listeners }, (_, index) => {
            kept[index] = [];
            return receiver.onMessage((message: WireMessage) => {
              if (message.kind !== 'update') return;
              // The receiver's update must share no object with the sender's.
              const delta = message.update.delta as Array<{ value?: unknown }>;
              if (sent.has(message.update) || delta.some((patch) => sent.has(patch.value))) {
                shared = true;
              }
              kept[index]!.push(takeReceivedCopy(message.update));
            });
          });
          try {
            frames.forEach((isUpdate, index) => {
              if (!isUpdate) return sender.post({ kind: 'topic-gap', topic: 't' });
              const value = { n: index };
              const update = {
                generation: 1,
                baseSequence: index,
                sequence: index + 1,
                timestamp: 0,
                delta: [{ op: 'add', path: ['k'], value }],
              };
              sent.add(update);
              sent.add(value);
              sender.post({ kind: 'update', topic: 't', update });
            });
            await settle();
            if (shared) throw new Error(`${kind}: a receiver got the sender's own object`);
            const updates = frames.filter(Boolean).length;
            for (let index = 0; index < listeners; index += 1) {
              const own = kept[index]!;
              if (own.length !== updates) throw new Error(`listener ${index} missed updates`);
              const want = listeners === 1;
              if (own.some((value) => value !== want)) {
                throw new Error(
                  `${kind}, ${listeners} listener(s): listener ${index} could keep ${JSON.stringify(own)}`
                );
              }
            }
          } finally {
            for (const unsubscribe of unsubscribes) unsubscribe();
            sender.close?.();
            receiver.close?.();
          }
        }
      )
    );
  });
});
