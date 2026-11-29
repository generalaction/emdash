import type { Unsubscribe } from '@emdash/shared';
import { markReceivedCopy } from '../ownership';
import { isWireMessage, type WireMessage, type WireTransport } from '../protocol';

export type DomPortLike = {
  postMessage(message: unknown): void;
  start?(): void;
  close?(): void;
  addEventListener(event: string, cb: (event: { data?: unknown }) => void): void;
  removeEventListener?(event: string, cb: (event: { data?: unknown }) => void): void;
};

export function domPortTransport(port: DomPortLike): WireTransport {
  const disconnectListeners = new Set<() => void>();
  const callbacks = new Set<(message: WireMessage) => void>();
  // One native listener dispatches to every callback, so a message is marked once, and only
  // when a single callback will read it (see ownership.ts).
  const dispatch = (event: { data?: unknown }): void => {
    if (!isWireMessage(event.data)) return;
    // postMessage structured-cloned it: the receiver's own copy.
    if (callbacks.size === 1) markReceivedCopy(event.data);
    for (const cb of [...callbacks]) cb(event.data);
  };
  let listening = false;
  const notifyDisconnect = (): void => {
    for (const listener of disconnectListeners) listener();
  };

  port.addEventListener('close', notifyDisconnect);
  port.start?.();

  return {
    post: (message) => port.postMessage(message),
    onMessage(cb): Unsubscribe {
      callbacks.add(cb);
      if (!listening) {
        listening = true;
        port.addEventListener('message', dispatch);
      }
      return () => {
        callbacks.delete(cb);
        if (callbacks.size === 0 && listening) {
          listening = false;
          port.removeEventListener?.('message', dispatch);
        }
      };
    },
    onDisconnect(cb): Unsubscribe {
      disconnectListeners.add(cb);
      return () => disconnectListeners.delete(cb);
    },
    close() {
      if (listening) port.removeEventListener?.('message', dispatch);
      listening = false;
      callbacks.clear();
      port.removeEventListener?.('close', notifyDisconnect);
      disconnectListeners.clear();
      port.close?.();
    },
  };
}
