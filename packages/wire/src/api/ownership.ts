/**
 * Ownership of live updates delivered by a transport.
 *
 * A replica keeps a patch's values in its state without copying them only when nothing else
 * holds them. A transport that deserializes (stream, ports, Electron) or copies (memory) every
 * message hands the receiver objects nobody else has; it marks each received update with
 * `markReceivedCopy`. The materializer calls `takeReceivedCopy`, which succeeds once per mark:
 * the first consumer of a delivered update owns it, and any other consumer of the same object
 * (a second replica attached to the topic on the same connection) copies it. An update that
 * was never marked (a direct `LiveSource.subscribe`, a worker channel, a transport added later)
 * is copied too, so forgetting to mark costs a copy, never isolation.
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
