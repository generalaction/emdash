import { cell, type Cell } from '@emdash/wire/state';
import {
  wireTerminalUrlDetector,
  type DetectedPreviewUrl,
  type TerminalPortProbe,
} from './url-detector';

export type PreviewTrackerSource = {
  emitData(chunk: string): void;
  emitExit(): void;
  dispose(): void;
};

export type PreviewTrackerOptions<K, R> = {
  list?: Cell<Record<string, R>>;
  portProbe?: TerminalPortProbe;
  now: () => number;
  keyId: (key: K) => string;
  record: (key: K, server: DetectedPreviewUrl, detectedAt: number) => R;
};

/** Shared URL-detector source and dev-server record lifecycle for PTY-backed runtimes. */
export function createPreviewTracker<K, R>(
  options: PreviewTrackerOptions<K, R>
): {
  list: Cell<Record<string, R>>;
  sourceFor(key: K): PreviewTrackerSource;
  has(id: string): boolean;
  close(id: string): void;
  dispose(): void;
} {
  const list = options.list ?? cell<Record<string, R>>({});
  const sources = new Map<string, PreviewTrackerSource>();
  const serverId = (id: string, server: DetectedPreviewUrl) =>
    `${id}:${server.protocol}:${server.port}`;
  const prune = (id: string) =>
    list.update((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([key]) => !key.startsWith(`${id}:`)))
    );
  const sourceFor = (key: K): PreviewTrackerSource => {
    const id = options.keyId(key);
    const existing = sources.get(id);
    if (existing) return existing;
    const dataHandlers: Array<(chunk: string) => void> = [];
    const exitHandlers: Array<() => void> = [];
    const stop = wireTerminalUrlDetector({
      pty: {
        onData: (handler) => dataHandlers.push(handler),
        onExit: (handler) => exitHandlers.push(handler),
      },
      ...(options.portProbe ? { portProbe: options.portProbe } : {}),
      onDetected: (server) => {
        const idForServer = serverId(id, server);
        list.update((previous) => ({
          ...previous,
          [idForServer]: options.record(key, server, options.now()),
        }));
      },
      onSourceClosed: (event) => {
        if (event.reason === 'local-probe-failed') {
          const idForServer = serverId(id, event.server);
          list.update((previous) => {
            if (!(idForServer in previous)) return previous;
            const { [idForServer]: _removed, ...rest } = previous;
            return rest;
          });
        } else prune(id);
      },
    });
    const source: PreviewTrackerSource = {
      emitData: (chunk) => dataHandlers.forEach((handler) => handler(chunk)),
      emitExit: () => exitHandlers.forEach((handler) => handler()),
      dispose: stop,
    };
    sources.set(id, source);
    return source;
  };
  const close = (id: string) => {
    const source = sources.get(id);
    if (source) {
      source.emitExit();
      source.dispose();
      sources.delete(id);
    }
    prune(id);
  };
  return {
    list,
    sourceFor,
    has: (id) => sources.has(id),
    close,
    dispose: () => {
      for (const source of sources.values()) source.dispose();
      sources.clear();
      list.set({});
    },
  };
}
