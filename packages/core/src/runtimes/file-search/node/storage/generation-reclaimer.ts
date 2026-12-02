import type { Scope } from '@emdash/shared/concurrency';

type ReclaimableStore = Readonly<{
  listRoots(): ReadonlyArray<{ id: number }>;
  reclaimStep(rootId: number): boolean;
}>;

/**
 * Deletes every generation that is neither published nor being built, for all roots, in bounded
 * steps on the runtime's scope: once on open (rows a crash or quit left mid-build) and after every
 * publish or discard, so a failed or cancelled build never waits for a later successful one.
 */
export class GenerationReclaimer {
  private running: Promise<void> | undefined;
  private requested = false;

  constructor(
    private readonly store: ReclaimableStore,
    private readonly scope: Scope,
    private readonly onError: (context: string, error: unknown) => void
  ) {}

  request(): void {
    if (this.scope.state !== 'open') return;
    this.requested = true;
    if (this.running) return;
    const run = this.scope.run('file-search-reclaim', async (signal) => {
      while (this.requested && !signal.aborted) {
        this.requested = false;
        for (const root of this.store.listRoots()) {
          while (!signal.aborted) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (!this.store.reclaimStep(root.id)) break;
          }
        }
      }
    });
    this.running = run
      .value()
      .catch((error: unknown) => {
        if (!this.scope.signal.aborted) this.onError('file-search reclaim failed', error);
      })
      .finally(() => (this.running = undefined));
  }

  /** Settles once no reclaim is running or requested. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }
}
