import type { WireTransport } from '../protocol';
import { portTransport, type PortLike } from './port';

export type DomPortLike = {
  postMessage(message: unknown): void;
  start?(): void;
  close?(): void;
  addEventListener(event: string, cb: (event: { data?: unknown }) => void): void;
  removeEventListener?(event: string, cb: (event: { data?: unknown }) => void): void;
};

/** The events a DOM port is watched for; `portTransport` also asks for Node's 'exit' and 'error'. */
const DOM_PORT_EVENTS = new Set(['message', 'close']);

export function domPortTransport(port: DomPortLike): WireTransport {
  const adapter: PortLike = {
    postMessage: (message) => port.postMessage(message),
    on(event, cb) {
      if (DOM_PORT_EVENTS.has(event)) port.addEventListener(event, cb);
    },
    off(event, cb) {
      if (DOM_PORT_EVENTS.has(event)) port.removeEventListener?.(event, cb);
    },
    close: () => port.close?.(),
  };
  const transport = portTransport(adapter);
  port.start?.();
  return transport;
}
