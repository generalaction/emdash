/**
 * Ownership of live updates delivered by a transport.
 *
 * Rule: an update may be kept by reference only when it is delivered to exactly one consumer
 * that applies it immediately. A transport that deserializes (stream, ports, Electron) or copies
 * (memory) every message marks a received update with `markReceivedCopy`, but only when it has a
 * single listener. Every point where an update would reach more than one reader, or be kept for
 * later, revokes the mark before any reader runs: `connect()` when a topic has several
 * subscribers, the follower when it holds an update during a resync, and a replica that
 * re-publishes updates to its own subscribers. Each reader then copies from an object nobody
 * keeps (`takeReceivedCopy` fails), so no reader can change what another one copies later.
 * An update that was never marked (a direct `LiveSource.subscribe`, a worker channel, a
 * transport added later) is copied too: forgetting to mark costs a copy, never isolation.
 */
const receivedCopies = new WeakSet<object>();

/** Marks the update inside `message` as a private copy for this receiver. */
export function markReceivedCopy(message: unknown): void {
  if (typeof message !== 'object' || message === null) return;
  if ((message as { kind?: unknown }).kind !== 'update') return;
  const update = (message as { update?: unknown }).update;
  if (typeof update === 'object' && update !== null) receivedCopies.add(update);
}

/** True, once, if `update` was marked as a private copy: the caller now owns its values. */
export function takeReceivedCopy(update: object): boolean {
  return receivedCopies.delete(update);
}

/** The update will reach more than one reader or be kept for later: nobody may keep it. */
export function revokeReceivedCopy(update: object): void {
  receivedCopies.delete(update);
}
