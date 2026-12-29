import type { Readable, Writable } from 'node:stream';
import type { Controller } from '@emdash/wire/rpc';
import { serve, streamTransport } from '@emdash/wire/rpc';

export type StdioStreams = {
  input: Readable;
  output: Writable;
};

export type StdioServeOptions = Partial<StdioStreams> & {
  /**
   * Runs at most once, when the only client is gone: the input ended, or either stream closed or
   * failed. Never runs after the returned function was called.
   */
  onDisconnect?: () => void;
};

export function serveStdio(controller: Controller, options: StdioServeOptions = {}): () => void {
  const { input = process.stdin, output = process.stdout, onDisconnect } = options;
  const transport = streamTransport(input, output);
  const stopServing = serve(transport, controller);
  const unsubscribe = onDisconnect && transport.onDisconnect(onDisconnect);
  // A stream that is already over emits nothing more, so the transport would never notice it.
  if (input.readableEnded || input.destroyed || output.writableEnded || output.destroyed) {
    transport.close?.();
  }
  return () => {
    unsubscribe?.();
    stopServing();
  };
}
