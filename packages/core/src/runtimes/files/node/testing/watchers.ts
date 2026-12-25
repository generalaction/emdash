import { ok } from '@emdash/shared';
import type { IWatchService, WatchEvent, WatchOptions } from '#services/fs-watch/api';

export class SilentWatcher implements IWatchService {
  watch() {
    return { ready: async () => ok(undefined), release: async () => {} };
  }

  async dispose(): Promise<void> {}
}

export class ManualWatcher implements IWatchService {
  private readonly entries = new Map<
    string,
    { onEvents: (events: WatchEvent[]) => void; options: WatchOptions }
  >();

  watch(root: string, onEvents: (events: WatchEvent[]) => void, options: WatchOptions = {}) {
    this.entries.set(root, { onEvents, options });
    return {
      ready: async () => ok(undefined),
      release: async () => {
        this.entries.delete(root);
      },
    };
  }

  watchedRoots(): string[] {
    return [...this.entries.keys()];
  }

  optionsFor(root: string): WatchOptions | undefined {
    return this.entries.get(root)?.options;
  }

  emit(root: string, events: WatchEvent[]): void {
    this.entries.get(root)?.onEvents(events);
  }

  resync(root: string): void {
    this.entries.get(root)?.options.onResync?.();
  }

  async dispose(): Promise<void> {
    this.entries.clear();
  }
}
