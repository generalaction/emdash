// Test support for the oversized-message tests: serve() and connect(replaceable(stream)) over an
// in-memory byte pipe, as the desktop and the workspace server are connected. Not exported.
import { EventEmitter } from 'node:events';
import type { LiveSource } from './channel';
import { connect } from './connect';
import type { Controller, LiveTopicKind } from './controller';
import { WireError, type WireMessage } from './protocol';
import { serve, type ServeOptions } from './serve';
import { replaceableTransport } from './transports/replaceable';
import { streamTransport } from './transports/stream';

export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const MiB = 1024 * 1024;
/** Every error that travels on the wire is capped well below the frame limit. */
export const MAX_ERROR_FRAME_BYTES = 256 * 1024;

/** A byte pipe like a socket (it has events, so serve() uses its outbound scheduler). */
export function pipe() {
  const input = new EventEmitter();
  const frames: number[] = [];
  const output = {
    write(chunk: string | Uint8Array) {
      frames.push(typeof chunk === 'string' ? chunk.length : chunk.byteLength);
      queueMicrotask(() => input.emit('data', chunk));
      return true;
    },
    on() {},
  };
  return { input, output, frames };
}

export async function* bytesSource(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

export async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

export type Sources = Map<string, { source: LiveSource; kind: LiveTopicKind }>;

/** Makes a transport refuse blob chunks as too large, as if one were over the frame limit. */
export function refusingBlobChunks(transport: ReturnType<typeof streamTransport>) {
  const check = (message: { kind: string }) => {
    if (message.kind === 'blob-chunk')
      throw new WireError('TOO_LARGE', 'Wire message is too large');
  };
  const outbound = transport.outbound;
  return {
    ...transport,
    post(message: Parameters<typeof transport.post>[0]) {
      check(message);
      transport.post(message);
    },
    ...(outbound
      ? {
          outbound: {
            ...outbound,
            encode(message: Parameters<typeof outbound.encode>[0]) {
              check(message);
              return outbound.encode(message);
            },
          },
        }
      : {}),
  };
}

/** serve() and connect(replaceable(stream)) over a pipe pair, as desktop and workspace server. */
export function link(
  controller: Controller,
  refuseBlobChunks: 'client' | 'server' | undefined = undefined,
  serveOptions: Omit<ServeOptions, 'instrumentation'> = {},
  /** Called whenever the server encodes a frame (lets a test make encoding take time). */
  onServerEncode?: (message: WireMessage) => void
) {
  const toClient = pipe();
  const toServer = pipe();
  const serverStream = streamTransport(toServer.input as never, toClient.output);
  const outbound = serverStream.outbound;
  if (onServerEncode && outbound) {
    const encode = outbound.encode;
    outbound.encode = (message) => {
      onServerEncode(message);
      return encode(message);
    };
  }
  const clientStream = streamTransport(toClient.input as never, toServer.output);
  const serverTransport =
    refuseBlobChunks === 'server' ? refusingBlobChunks(serverStream) : serverStream;
  const clientTransport =
    refuseBlobChunks === 'client' ? refusingBlobChunks(clientStream) : clientStream;
  const disconnects: string[] = [];
  serverTransport.onDisconnect(() => disconnects.push('server'));
  clientTransport.onDisconnect(() => disconnects.push('client'));
  let snapshots = 0;
  const stop = serve(serverTransport, controller, {
    ...serveOptions,
    instrumentation: { snapshot: () => (snapshots += 1) },
  });
  const transport = replaceableTransport();
  transport.onDisconnect(() => disconnects.push('replaceable'));
  transport.install(clientTransport);
  const connection = connect(transport, { maxHeldCalls: 0, callTimeoutMs: 0 });
  return {
    connection,
    transport,
    disconnects,
    toClient,
    toServer,
    get snapshots() {
      return snapshots;
    },
    close() {
      connection.dispose();
      stop();
    },
  };
}

export function liveController(
  sources: Sources,
  call: Controller['call'] = async () => 'pong'
): Controller {
  return {
    call,
    resolveLive: (topic) => sources.get(topic)?.source ?? null,
    acquireLive: (topic) => {
      const entry = sources.get(topic);
      return entry ? { ready: async () => entry.source, release: async () => {} } : null;
    },
    liveTopicKind: (topic) => sources.get(topic)?.kind,
  };
}

export function handleFor(connection: ReturnType<typeof connect>, topic: string) {
  return {
    topic,
    snapshot: () => connection.snapshot(topic),
    attach: (push: never, options?: never) => connection.attach(topic, push, options),
  } as never;
}
