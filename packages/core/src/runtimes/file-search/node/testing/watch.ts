import { ok } from '@emdash/shared';
import type { IWatchService } from '#services/fs-watch/api';

export class NoopWatchService implements IWatchService {
  watch() {
    return { ready: async () => ok(undefined), release: async () => {} };
  }

  async dispose(): Promise<void> {}
}
