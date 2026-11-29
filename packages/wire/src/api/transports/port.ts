import type { Unsubscribe } from '@emdash/shared';
import { markReceivedCopy } from '../ownership';
import { isWireMessage, type WireMessage, type WireTransport } from '../protocol';

export type PortLike = {
  postMessage(message: unknown): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
  off?(event: string, cb: (...args: unknown[]) => void): void;
  removeListener?(event: string, cb: (...args: unknown[]) => void): void;
  close?(): void;
};

export function portTransport(port: PortLike): WireTransport {
  const disconnectListeners = new Set<() => void>();
  const callbacks = new Set<(message: WireMessage) => void>();
  // One native listener dispatches to every callback, so a message is marked once, and only
  // when a single callback will read it (see ownership.ts).
  const dispatch = (...args: unknown[]): void => {
    const event = args[0];
    if (!isPortMessageEvent(event)) return;
    if (!isWireMessage(event.data)) return;
    // postMessage structured-cloned it: the receiver's own copy.
    if (callbacks.size === 1) markReceivedCopy(event.data);
    for (const cb of [...callbacks]) cb(event.data);
  };
  let listening = false;
  const notifyDisconnect = (): void => {
    for (const listener of disconnectListeners) listener();
  };

  port.on('close', notifyDisconnect);
  port.on('exit', notifyDisconnect);
  port.on('error', notifyDisconnect);

  return {
    post: (message) => port.postMessage(message),
    onMessage(cb): Unsubscribe {
      callbacks.add(cb);
      if (!listening) {
        listening = true;
        port.on('message', dispatch);
      }
      return () => {
        callbacks.delete(cb);
        if (callbacks.size === 0 && listening) {
          listening = false;
          removePortListener(port, 'message', dispatch);
        }
      };
    },
    onDisconnect(cb): Unsubscribe {
      disconnectListeners.add(cb);
      return () => disconnectListeners.delete(cb);
    },
    close() {
      if (listening) removePortListener(port, 'message', dispatch);
      listening = false;
      callbacks.clear();
      removePortListener(port, 'close', notifyDisconnect);
      removePortListener(port, 'exit', notifyDisconnect);
      removePortListener(port, 'error', notifyDisconnect);
      disconnectListeners.clear();
      port.close?.();
    },
  };
}

function removePortListener(
  port: PortLike,
  event: 'message' | 'close' | 'exit' | 'error',
  cb: (...args: unknown[]) => void
): void {
  port.off?.(event, cb);
  port.removeListener?.(event, cb);
}

function isPortMessageEvent(value: unknown): value is { data: unknown } {
  return typeof value === 'object' && value !== null && 'data' in value;
}
