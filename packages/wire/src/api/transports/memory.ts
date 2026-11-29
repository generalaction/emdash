import type { Unsubscribe } from '@emdash/shared';
import { clonePlainData } from '../../live/state/patch-safety';
import { markReceivedCopy } from '../ownership';
import type { WireMessage, WireTransport } from '../protocol';

type MemoryEndpoint = WireTransport & {
  disconnect(): void;
  close(): void;
};

export type MemoryTransportPair = {
  left: MemoryEndpoint;
  right: MemoryEndpoint;
  disconnect(): void;
};

export function memoryTransportPair(): MemoryTransportPair {
  const leftMessages = new Set<(message: WireMessage) => void>();
  const rightMessages = new Set<(message: WireMessage) => void>();
  const leftDisconnects = new Set<() => void>();
  const rightDisconnects = new Set<() => void>();
  let connected = true;

  const left = createEndpoint(leftMessages, rightMessages, leftDisconnects, () => connected);
  const right = createEndpoint(rightMessages, leftMessages, rightDisconnects, () => connected);

  const disconnect = (): void => {
    if (!connected) return;
    connected = false;
    for (const listener of leftDisconnects) listener();
    for (const listener of rightDisconnects) listener();
  };

  return {
    left: { ...left, disconnect, close: disconnect },
    right: { ...right, disconnect, close: disconnect },
    disconnect,
  };
}

function createEndpoint(
  incoming: Set<(message: WireMessage) => void>,
  outgoing: Set<(message: WireMessage) => void>,
  disconnects: Set<() => void>,
  isConnected: () => boolean
): WireTransport {
  return {
    post(message) {
      if (!isConnected()) throw new Error('Memory transport disconnected');
      // Copy at the boundary, as a serializing transport would, so neither side shares mutable
      // structure with the other (blob bytes excepted). The copy is the receiver's own.
      const delivered = message.kind === 'blob-chunk' ? message : clonePlainData(message);
      queueMicrotask(() => {
        if (!isConnected()) return;
        // The copy is the receiver's own only if a single listener reads it (see ownership.ts).
        if (outgoing.size === 1) markReceivedCopy(delivered);
        for (const listener of [...outgoing]) listener(delivered);
      });
    },
    onMessage(cb): Unsubscribe {
      incoming.add(cb);
      return () => incoming.delete(cb);
    },
    onDisconnect(cb): Unsubscribe {
      disconnects.add(cb);
      return () => disconnects.delete(cb);
    },
  };
}
