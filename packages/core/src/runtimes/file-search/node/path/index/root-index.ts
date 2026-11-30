import type { Run, Scope } from '@emdash/shared/concurrency';
import {
  monotonicClock,
  throwIfAborted,
  waitWithSignal,
  type Clock,
  type RetrySchedule,
  type TimerHandle,
} from '@emdash/shared/scheduling';
import { cell, peek, type Cell, type Readable } from '@emdash/wire/state';
import {
  ROOT_RELATIVE_PATH,
  type HostAbsolutePath,
  type PortableRelativePath,
} from '#primitives/path/api';
import type { PathSearchError } from '#runtimes/file-search/api';
import type { IWatchService, WatchEvent } from '#services/fs-watch/api';
import { toExpectedRootOrIndexError } from '../../error-mapping';
import type { FileSearchExclusions } from '../../exclusions';
import { hostAbsolutePathFromNative } from '../../native-paths';
import type { StoredFileSearchRoot } from '../../root/registered-root';
import { affectedSubtrees } from './affected-subtrees';
import type {
  PathIndexBuild,
  PathIndexEntry,
  PathIndexPatch,
  PathIndexStore,
} from './path-index-store';
import type { PathScanner } from './scanner';
import { WatchSupervisor, type WatchSupervisorHealth } from './watch-supervisor';

const WATCH_DEBOUNCE_MS = 50;
const SCAN_WRITE_BATCH_SIZE = 500;
/** A follow-up rebuild waits this multiple of the previous build's own duration, capped. */
const REBUILD_COOLDOWN_FACTOR = 4;
const MAX_REBUILD_COOLDOWN_MS = 30 * 60_000;

type RunLimited = <T>(signal: AbortSignal, operation: () => Promise<T>) => Promise<T>;

type RootIndexOptions = Readonly<{
  root: StoredFileSearchRoot;
  store: PathIndexStore;
  watcher: IWatchService;
  scanner: PathScanner;
  exclusions: FileSearchExclusions;
  scope: Scope;
  runScan: RunLimited;
  runWatchStart: RunLimited;
  watchRetrySchedule?: RetrySchedule;
  degradedPollMs?: number;
  clock?: Clock;
  onError?: (context: string, error: unknown) => void;
}>;

export type RootIndexFailure =
  | Readonly<{ expected: PathSearchError }>
  | Readonly<{ unexpected: unknown }>;

export type RootIndexStatus =
  | Readonly<{ kind: 'building' }>
  | Readonly<{ kind: 'ready' }>
  | Readonly<{ kind: 'failed'; failure: RootIndexFailure }>;

/** Keeps one registered root's published path generation current. */
export class RootIndex {
  private readonly scope: Scope;
  private readonly root: HostAbsolutePath;
  private readonly supervisor: WatchSupervisor;
  private publicationState:
    | { kind: 'published' }
    | { kind: 'building'; patches: PathIndexPatch[] } = {
    kind: 'published',
  };
  private eventQueue: Promise<void> = Promise.resolve();
  private reconcileRun: Run<void> | undefined;
  private readonly clock: Clock;
  private followUpRequested = false;
  private followUpTimer: TimerHandle | undefined;
  private earliestFollowUpAt = 0;
  private published = false;
  private readonly currentStatus: Cell<RootIndexStatus> = cell(
    { kind: 'building' },
    { equals: sameSteadyStatus }
  );
  private attached = false;
  private needsGapClose = false;

  constructor(private readonly options: RootIndexOptions) {
    this.root = hostAbsolutePathFromNative(options.root.rootPath);
    this.scope = options.scope.child(`file-search-root-${options.root.id}`);
    this.clock = options.clock ?? monotonicClock;
    this.scope.add(() => this.followUpTimer?.dispose());
    this.supervisor = new WatchSupervisor({
      rootPath: options.root.rootPath,
      watcher: options.watcher,
      ignoreGlobs: options.exclusions.watchIgnoreGlobs(),
      debounceMs: WATCH_DEBOUNCE_MS,
      scope: this.scope,
      runWatchStart: options.runWatchStart,
      retrySchedule: options.watchRetrySchedule,
      degradedPollMs: options.degradedPollMs,
      onEvents: (events) => this.enqueueEvents(events),
      clock: this.clock,
      onRefresh: () => this.requestReconcile(),
      onAttached: () => this.closeAttachmentGap(),
      isPermanentFailure: (error) => this.isPermanentWatchFailure(error),
      onError: options.onError,
    });
  }

  get status(): RootIndexStatus {
    return peek(this.currentStatus);
  }

  get statusChanges(): Readable<RootIndexStatus> {
    return this.currentStatus;
  }

  get watcherHealth(): WatchSupervisorHealth {
    return this.supervisor.health;
  }

  get watcherHealthChanges(): Readable<WatchSupervisorHealth> {
    return this.supervisor.healthChanges;
  }

  /** Coalesces concurrent requests and settles when the current reconciliation attempt settles. */
  reconcile(): Promise<void> {
    if (this.scope.state !== 'open') {
      return Promise.reject(new Error('Root index is disposed'));
    }
    if (this.reconcileRun) return this.reconcileRun.value();

    // A published generation keeps answering searches while the next one builds.
    if (!this.published && peek(this.currentStatus).kind !== 'failed') {
      this.currentStatus.set({ kind: 'building' });
    }
    this.followUpRequested = false;
    this.followUpTimer?.dispose();
    const run = this.scope.run('reconcile', (signal) => this.reconcileOnce(signal));
    this.reconcileRun = run;
    void run.exit.then(() => {
      if (this.reconcileRun === run) this.reconcileRun = undefined;
      if (this.followUpRequested) this.scheduleFollowUp();
    });
    return run.value();
  }

  private async reconcileOnce(signal: AbortSignal): Promise<void> {
    let build: PathIndexBuild | undefined;
    let scanStartedAt: number | undefined;
    const startedUnattached = !this.attached;
    if (startedUnattached) this.needsGapClose = true;
    try {
      throwIfAborted(signal, 'Root index cancelled');
      const activeBuild = this.options.store.beginBuild(this.options.root.id);
      build = activeBuild;
      this.publicationState = { kind: 'building', patches: [] };

      await this.options.runScan(signal, () => {
        scanStartedAt = this.clock.now();
        return this.populateBuild(activeBuild, signal);
      });

      // Events already queued run before this barrier. Later events run after the synchronous
      // publish below and therefore patch the newly-published generation.
      const barrier = this.eventQueue.then(() => undefined);
      this.eventQueue = barrier;
      await waitWithSignal(barrier, signal, 'Root index cancelled');
      throwIfAborted(signal, 'Root index cancelled');

      const finalPatches =
        this.publicationState.kind === 'building' ? this.publicationState.patches : [];
      activeBuild.publish(finalPatches);
      this.publicationState = { kind: 'published' };
      this.published = true;
      if (!startedUnattached) this.needsGapClose = false;
      this.currentStatus.set({ kind: 'ready' });
      await this.reclaim(signal);
    } catch (error) {
      if (build) {
        try {
          build.discard();
        } catch (discardError) {
          this.report('file-search path-index discard failed', discardError);
        }
      }
      this.publicationState = { kind: 'published' };
      this.currentStatus.set({ kind: 'failed', failure: this.classifyFailure(error) });
      throw error;
    } finally {
      // The build's own time: queueing behind other scans does not lengthen the cooldown.
      if (scanStartedAt !== undefined) {
        const builtMs = this.clock.now() - scanStartedAt;
        this.earliestFollowUpAt =
          this.clock.now() + Math.min(builtMs * REBUILD_COOLDOWN_FACTOR, MAX_REBUILD_COOLDOWN_MS);
      }
    }
  }

  /** Deletes superseded generations in bounded steps, yielding so searches interleave. */
  private async reclaim(signal: AbortSignal): Promise<void> {
    try {
      while (!signal.aborted && this.options.store.reclaimStep(this.options.root.id)) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } catch (error) {
      this.report('file-search reclaim failed', error);
    }
  }

  private async closeAttachmentGap(): Promise<void> {
    this.attached = true;
    if (this.needsGapClose) this.requestReconcile();
    while (this.reconcileRun) await this.reconcileRun.exit;
  }

  private isPermanentWatchFailure(error: unknown): boolean {
    const expected = toExpectedRootOrIndexError(
      this.root,
      error,
      'File-search watcher could not attach to the root',
      'root'
    );
    if (expected?.type !== 'root-unavailable') return false;
    return expected.reason === 'not-found' || expected.reason === 'not-a-directory';
  }

  private async populateBuild(build: PathIndexBuild, signal: AbortSignal): Promise<void> {
    let batch: PathIndexEntry[] = [];
    for await (const entry of this.options.scanner.scan(
      this.options.root.rootPath,
      ROOT_RELATIVE_PATH,
      { signal, exclusions: this.options.exclusions }
    )) {
      batch.push(entry);
      if (batch.length < SCAN_WRITE_BATCH_SIZE) continue;
      build.append(batch);
      batch = [];
    }
    if (batch.length > 0) build.append(batch);
  }

  private enqueueEvents(events: WatchEvent[]): void {
    if (this.scope.state !== 'open' || events.length === 0) return;
    if (events.every((event) => event.kind === 'update')) {
      const status = peek(this.currentStatus);
      if (status.kind === 'ready') return;
      if (status.kind === 'failed') {
        this.requestReconcile();
        return;
      }
    }

    const previous = this.eventQueue;
    const run = this.scope.run('watch-patch', async (signal) => {
      await waitWithSignal(previous, signal, 'Root index cancelled');
      const paths = affectedSubtrees(events, this.options.root.rootPath, this.options.exclusions);
      if (paths.some((entry) => entry === ROOT_RELATIVE_PATH)) {
        this.requestReconcile();
        return;
      }

      const patches: PathIndexPatch[] = [];
      for (const relativePath of paths) {
        patches.push(await this.patchForPath(relativePath, signal));
      }
      if (patches.length === 0 || this.awaitsFirstGeneration()) return;

      if (this.publicationState.kind === 'building') {
        this.publicationState.patches.push(...patches);
      } else this.options.store.applyPublishedPatches(this.options.root.id, patches);
    });
    this.eventQueue = run.value().catch((error: unknown) => {
      if (this.scope.signal.aborted) return;
      this.currentStatus.set({ kind: 'failed', failure: this.classifyFailure(error) });
      this.report('file-search watcher patch failed', error);
      this.requestReconcile();
    });
  }

  private async patchForPath(
    relativePath: PortableRelativePath,
    signal: AbortSignal
  ): Promise<PathIndexPatch> {
    const entries: PathIndexEntry[] = [];
    await this.options.runScan(signal, async () => {
      for await (const entry of this.options.scanner.scan(
        this.options.root.rootPath,
        relativePath,
        { signal, exclusions: this.options.exclusions }
      )) {
        entries.push(entry);
      }
    });

    if (entries.length === 1 && entries[0].path === relativePath && entries[0].kind === 'file') {
      return { kind: 'upsert', entry: entries[0] };
    }
    if (entries.length === 0) return { kind: 'delete-subtree', path: relativePath };
    return { kind: 'replace-subtree', path: relativePath, entries };
  }

  /** Before any build has published, the coming full scan sees what an event reports. */
  private awaitsFirstGeneration(): boolean {
    if (this.published || this.publicationState.kind === 'building') return false;
    const root = this.options.root.rootKey;
    return this.options.store.searchPaths(root, '', ['file', 'directory'], 1).kind === 'not-ready';
  }

  /**
   * Background rebuild requests coalesce into at most one follow-up, which starts no sooner than
   * the cooldown after the previous build published.
   */
  private requestReconcile(): void {
    if (this.scope.state !== 'open') return;
    this.followUpRequested = true;
    if (!this.reconcileRun) this.scheduleFollowUp();
  }

  private scheduleFollowUp(): void {
    if (this.scope.state !== 'open' || this.reconcileRun || this.followUpTimer?.active) return;
    const delayMs = this.earliestFollowUpAt - this.clock.now();
    if (delayMs > 0) {
      this.followUpTimer = this.clock.schedule(delayMs, () => this.startFollowUp(), {
        unref: true,
      });
    } else this.startFollowUp();
  }

  private startFollowUp(): void {
    if (!this.followUpRequested || this.scope.state !== 'open' || this.reconcileRun) return;
    void this.reconcile().catch((error: unknown) => {
      if (!this.scope.signal.aborted) {
        this.report('file-search reconciliation failed', error);
      }
    });
  }

  private report(context: string, error: unknown): void {
    this.options.onError?.(context, error);
  }

  private classifyFailure(error: unknown): RootIndexFailure {
    const expected = toExpectedRootOrIndexError(
      this.root,
      error,
      'The file-search index could not be built',
      'path-index'
    );
    return expected ? { expected } : { unexpected: error };
  }
}

/** Building/ready re-announcements are no-ops; failures always publish. */
function sameSteadyStatus(left: RootIndexStatus, right: RootIndexStatus): boolean {
  return left.kind === right.kind && left.kind !== 'failed';
}
