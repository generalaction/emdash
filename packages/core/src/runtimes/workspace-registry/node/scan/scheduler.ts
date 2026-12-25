import path from 'node:path';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { EMDASH_CONFIG_FILE } from '#primitives/emdash-config/api';
import { nativePathIdentityKey } from '#primitives/path/api';
import { watchConfigFile, type ConfigFileWatcher } from '#services/config-model/node';
import {
  gitMetadataWatchProfile,
  workspaceContentWatchIgnore,
  type GitMetadataWatchProfile,
  type IWatchService,
  type WatchEvent,
  type WatchHandle,
} from '#services/fs-watch/api';
import type { WorkspaceKind } from '../../api/schemas';

/**
 * What the scheduler asks the runtime to do. Repository scans reconcile worktree sets.
 *
 * Workspace modes, narrowest first:
 * - `refs`: ref-only change — no status, no untracked counting.
 * - `content`: this record's working tree changed — observe this record only, with no
 *   repository reconcile. Working-tree events and resyncs use it, so a change in one
 *   worktree never rescans its siblings.
 * - `full`: reconcile through the owning repository, so relinks and locked/prunable land.
 */
export type ScanRequest =
  | { kind: 'repository'; id: string }
  | { kind: 'workspace'; id: string; mode: 'content' | 'full' | 'refs' };

/** The scheduler's view of one registry record. */
export type ScanTarget = {
  id: string;
  kind: WorkspaceKind;
  path: string;
  parentId: string | null;
  /** The `.git/worktrees/<name>` admin entry, for per-worktree gitdir event routing. */
  gitAdminName: string | null;
  observedStatus: 'present' | 'missing';
  lastObservedAt: number;
};

export type WorkspaceScanSchedulerOptions = {
  /** Null when the host has no watcher; the polling floor then carries freshness alone. */
  watcher: IWatchService | null;
  execute: (request: ScanRequest) => Promise<void>;
  listTargets: () => ScanTarget[];
  /**
   * Activity gate: active workspaces hold a working-tree watch and coalesce on a shorter
   * debounce; idle ones rely on the polling floor.
   */
  isActive: (id: string) => boolean;
  /** Rereads one project root's `.emdash.json`; called when that file may have changed. */
  onConfigFileChange?: (id: string) => void;
  watchIgnore?: readonly string[];
  clock?: Clock;
  logger?: Logger;
  debounceMs?: number;
  activeDebounceMs?: number;
  /** The freshness floor: no record goes longer than this without a rescan. */
  pollIntervalMs?: number;
};

export const DEFAULT_SCAN_DEBOUNCE_MS = 2_000;
/**
 * Active workspaces coalesce on 1 s: task-card badges trailing a write burst
 * by ≤1 s + scan time is imperceptible, and the steady-state subprocess load
 * during agent write bursts drops to roughly a quarter of the previous 250 ms.
 */
export const DEFAULT_ACTIVE_SCAN_DEBOUNCE_MS = 1_000;
const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;

type PendingScan = {
  request: ScanRequest;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Event-driven freshness for the workspace registry (ADR 0005): fs events are the
 * primary trigger, classified into cheap ref-only scans vs full scans; rapid triggers
 * coalesce per record (full beats refs); a polling floor guarantees staleness is bounded
 * even when watchers fail. Working-tree watches exist only for active workspaces, so watch
 * usage scales with what is in use rather than with every registered path. The scheduler
 * never writes the registry — it only asks the sole-writer runtime to scan.
 */
export class WorkspaceScanScheduler {
  private readonly watcher: IWatchService | null;
  private readonly execute: (request: ScanRequest) => Promise<void>;
  private readonly listTargets: () => ScanTarget[];
  private readonly isActive: (id: string) => boolean;
  private readonly onConfigFileChange: ((id: string) => void) | undefined;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly debounceMs: number;
  private readonly activeDebounceMs: number;
  private readonly pollIntervalMs: number;
  private readonly contentWatchIgnore: string[];
  private readonly gitMetadataWatch: GitMetadataWatchProfile;

  private readonly watches = new Map<string, WatchHandle>();
  private readonly configWatches = new Map<string, { path: string; watcher: ConfigFileWatcher }>();
  private readonly pending = new Map<string, PendingScan>();
  /** Refcounted self-suppression: ids the registry is actively writing into. */
  private readonly muted = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly rerunAfterFlight = new Map<string, ScanRequest>();
  private targetsById = new Map<string, ScanTarget>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: WorkspaceScanSchedulerOptions) {
    this.watcher = options.watcher;
    this.execute = options.execute;
    this.listTargets = options.listTargets;
    this.isActive = options.isActive;
    this.onConfigFileChange = options.onConfigFileChange;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger ?? noopLogger;
    this.debounceMs = options.debounceMs ?? DEFAULT_SCAN_DEBOUNCE_MS;
    this.activeDebounceMs = options.activeDebounceMs ?? DEFAULT_ACTIVE_SCAN_DEBOUNCE_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.contentWatchIgnore = workspaceContentWatchIgnore(options.watchIgnore);
    this.gitMetadataWatch = gitMetadataWatchProfile();
  }

  start(): Promise<void> {
    const ready = this.reconcileWatches(false);
    this.pollTimer = setInterval(() => this.pollFloor(), this.pollIntervalMs);
    this.pollTimer.unref?.();
    return ready;
  }

  /** Called by the runtime after every records change: reconciles watches with targets. */
  syncWatches(): void {
    void this.reconcileWatches(true);
  }

  private reconcileWatches(reconcileOnReady: boolean): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const targets = this.listTargets();
    this.targetsById = new Map(targets.map((target) => [target.id, target]));
    this.reconcileConfigWatches(targets);
    if (this.watcher === null) return Promise.resolve();
    const desired = new Map<string, { target: ScanTarget; gitDir: boolean }>();
    const readiness: Promise<void>[] = [];
    for (const target of targets) {
      if (target.observedStatus !== 'present') continue;
      if (this.isActive(target.id)) {
        desired.set(workingTreeWatchKey(target.path), { target, gitDir: false });
      }
      if (target.kind === 'repository') {
        desired.set(gitDirWatchKey(target.path), { target, gitDir: true });
      }
    }

    for (const [key, handle] of this.watches) {
      if (!desired.has(key)) {
        this.watches.delete(key);
        void handle.release().catch(() => undefined);
      }
    }
    for (const [key, { target, gitDir }] of desired) {
      if (this.watches.has(key)) continue;
      const handleRef: { current?: WatchHandle } = {};
      const onError = (error: unknown): void => {
        this.logger.warn?.(`workspace watch failed: ${String(error)}`);
        const failedHandle = handleRef.current;
        if (failedHandle === undefined || this.watches.get(key) !== failedHandle) return;
        this.watches.delete(key);
        void failedHandle.release().catch(() => undefined);
      };
      const handle = gitDir
        ? this.watcher.watch(
            path.join(target.path, '.git'),
            (events) => this.onGitDirEvents(target.id, target.path, events),
            {
              ...this.gitMetadataWatch,
              onError,
              onResync: () => this.request({ kind: 'repository', id: target.id }),
            }
          )
        : this.watcher.watch(target.path, () => this.requestContentScan(target.id), {
            ignore: this.contentWatchIgnore,
            onError,
            onResync: () => this.requestContentScan(target.id),
          });
      handleRef.current = handle;
      this.watches.set(key, handle);
      const ready = handle.ready().then((attached) => {
        if (!attached.success || this.disposed || this.watches.get(key) !== handle) return;
        if (!reconcileOnReady) return;

        // Changes can land after the last scan but before the asynchronous watcher attaches.
        // Dynamic watches reconcile once at readiness so their attach gap cannot leave
        // observations stale. Startup instead waits for all watches, then scans the host once.
        if (gitDir) this.request({ kind: 'repository', id: target.id });
        else this.requestFullScan(target.id);
      });
      readiness.push(ready);
    }
    return Promise.all(readiness).then(() => undefined);
  }

  /**
   * Watches `.emdash.json` in every present project root, active or not. Its commands need
   * approval, so an edit has to be seen before the next activation, not at the next poll. Each
   * watch covers one directory without recursion; if it fails, the polling floor still applies.
   */
  private reconcileConfigWatches(targets: readonly ScanTarget[]): void {
    const onChange = this.onConfigFileChange;
    if (!onChange) return;
    const roots = new Map(
      targets
        .filter((target) => target.kind !== 'worktree' && target.observedStatus === 'present')
        .map((target) => [target.id, target.path])
    );
    for (const [id, watch] of this.configWatches) {
      if (roots.get(id) === watch.path) continue;
      this.configWatches.delete(id);
      watch.watcher.dispose();
    }
    for (const [id, rootPath] of roots) {
      if (this.configWatches.has(id)) continue;
      const onError = (error: unknown) => {
        this.logger.warn?.(`config watch for '${rootPath}' failed: ${String(error)}`);
        this.configWatches.delete(id);
      };
      try {
        const watcher = watchConfigFile(
          path.join(rootPath, EMDASH_CONFIG_FILE),
          () => onChange(id),
          {
            onError,
          }
        );
        this.configWatches.set(id, { path: rootPath, watcher });
      } catch (error) {
        onError(error);
        continue;
      }
      // Covers an edit between the last read and the watch.
      onChange(id);
    }
  }

  /**
   * Self-inflicted scan suppression (spec: scan minimization): while the registry
   * writes into a workspace (artifact copy) or a repository's git dir (background
   * fetch/push), its watcher-driven requests are dropped. The holder requests one
   * explicit scan on settle, so the trailing scan is deliberate, not event-driven.
   * Refcounted for overlapping holds; the returned release is idempotent.
   */
  mute(id: string): () => void {
    this.muted.set(id, (this.muted.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.muted.get(id) ?? 0;
      if (count <= 1) this.muted.delete(id);
      else this.muted.set(id, count - 1);
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    for (const pending of this.pending.values()) clearTimeout(pending.timer);
    this.pending.clear();
    for (const { watcher } of this.configWatches.values()) watcher.dispose();
    this.configWatches.clear();
    const handles = [...this.watches.values()];
    this.watches.clear();
    await Promise.allSettled(handles.map((handle) => handle.release()));
    await Promise.allSettled([...this.inFlight.values()]);
  }

  /** Classifies events inside a repository's git dir (refs vs index vs worktree admin). */
  private onGitDirEvents(repositoryId: string, repositoryPath: string, events: WatchEvent[]): void {
    // A muted repository is one the registry itself is writing into (background
    // fetch/push): drop the whole classification, fanout included — the writer
    // requests its own deliberate scan on settle.
    if (this.muted.has(repositoryId)) return;
    const gitDir = path.join(repositoryPath, '.git');
    let refs = false;
    let full = false;
    let reconcile = false;
    const worktreeRefs = new Set<string>();
    for (const event of events) {
      const rel = path.relative(gitDir, event.path).replace(/\\/g, '/');
      if (rel.startsWith('..')) continue;
      if (rel === 'FETCH_HEAD' || rel === 'ORIG_HEAD') {
        // Rewritten on every fetch/reset even when nothing changed — ignoring them
        // stops the 2-minute background fetch from fanning refs scans across every
        // worktree. A real ref update still arrives via refs/remotes/* or packed-refs.
        continue;
      }
      if (rel.startsWith('worktrees/') || rel === 'worktrees') {
        const segments = rel.split('/');
        if (segments.length <= 2) {
          // The `worktrees` dir or an admin entry itself appeared/disappeared:
          // membership may have changed — only this escalates to a reconcile.
          reconcile = true;
          continue;
        }
        const adminName = segments[1] ?? '';
        const file = segments.slice(2).join('/');
        if (file === 'gitdir') {
          // The entry's back-pointer is (re)written at add/repair/prune time.
          reconcile = true;
          continue;
        }
        if (file === 'index' || file.endsWith('.lock')) {
          // Staged-only changes: the working-tree watch covers real file changes
          // and the poll floor corrects staged-only staleness.
          continue;
        }
        if (file === 'FETCH_HEAD' || file === 'ORIG_HEAD') continue;
        // HEAD, logs/**, and anything else localized to one entry: a checkout or
        // commit in that single worktree — refs-only there, no repository rescan.
        worktreeRefs.add(adminName);
        continue;
      }
      if (rel === 'index') {
        full = true;
      } else {
        // refs/, HEAD, packed-refs, config, logs — all cheap-path triggers.
        refs = true;
      }
    }
    if (reconcile) {
      this.request({ kind: 'repository', id: repositoryId });
      return;
    }
    const targets = worktreeRefs.size > 0 || refs ? this.listTargets() : [];
    if (worktreeRefs.size > 0) {
      const targetByAdminName = new Map<string, ScanTarget>();
      for (const candidate of targets) {
        if (
          candidate.parentId === repositoryId &&
          candidate.gitAdminName !== null &&
          !targetByAdminName.has(candidate.gitAdminName)
        ) {
          targetByAdminName.set(candidate.gitAdminName, candidate);
        }
      }
      for (const adminName of worktreeRefs) {
        const target = targetByAdminName.get(adminName);
        if (target) {
          this.request({ kind: 'workspace', id: target.id, mode: 'refs' });
        } else {
          // An admin entry we don't know about: membership knowledge is stale.
          this.request({ kind: 'repository', id: repositoryId });
          return;
        }
      }
    }
    if (full) {
      // The common index belongs to the main checkout only: worktrees keep their own.
      this.request({ kind: 'workspace', id: repositoryId, mode: 'content' });
    }
    if (refs) {
      // Merges into the content request above when both arrived in one batch.
      this.request({ kind: 'workspace', id: repositoryId, mode: 'refs' });
      // Branch tips moved: every worktree's ahead/behind may have changed.
      for (const target of targets) {
        if (target.parentId === repositoryId && target.observedStatus === 'present') {
          this.request({ kind: 'workspace', id: target.id, mode: 'refs' });
        }
      }
    }
  }

  private request(request: ScanRequest): void {
    if (this.disposed || this.muted.has(request.id)) return;
    const key = request.id;

    if (this.inFlight.has(key)) {
      this.rerunAfterFlight.set(key, mergeRequests(this.rerunAfterFlight.get(key), request));
      return;
    }

    // A pending repository reconcile observes every child: drop their own pending scans.
    if (request.kind === 'repository') this.dropPendingChildScans(request.id);

    const existing = this.pending.get(key);
    if (existing) {
      existing.request = mergeRequests(existing.request, request);
      return;
    }

    const debounce = this.isActive(request.id) ? this.activeDebounceMs : this.debounceMs;
    const timer = setTimeout(() => this.fire(key), debounce);
    timer.unref?.();
    this.pending.set(key, { request, timer });
  }

  private dropPendingChildScans(repositoryId: string): void {
    for (const [key, pending] of this.pending) {
      if (this.targetsById.get(key)?.parentId !== repositoryId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(key);
    }
  }

  private requestFullScan(targetId: string): void {
    const target = this.targetsById.get(targetId);
    if (!target) return;
    if (this.muted.has(target.id)) return;
    this.request(fullScanRequest(target, this.targetsById));
  }

  /**
   * A working-tree change observes that record alone (#3428): escalating to the parent
   * repository would run status + diff in every sibling worktree on each event.
   */
  private requestContentScan(targetId: string): void {
    const target = this.targetsById.get(targetId);
    if (!target) return;
    if (this.muted.has(target.id)) return;
    // A parent reconcile that has not started yet will observe this record anyway. One
    // already in flight may have observed it before the change, so it does not count.
    if (
      target.parentId !== null &&
      this.pending.get(target.parentId)?.request.kind === 'repository'
    ) {
      return;
    }
    this.request({ kind: 'workspace', id: target.id, mode: 'content' });
  }

  private fire(key: string): void {
    const pending = this.pending.get(key);
    if (!pending || this.disposed) return;
    this.pending.delete(key);

    const flight = this.execute(pending.request)
      .catch((error) => this.logger.warn?.(`workspace scan failed: ${String(error)}`))
      .finally(() => {
        this.inFlight.delete(key);
        const rerun = this.rerunAfterFlight.get(key);
        if (rerun) {
          this.rerunAfterFlight.delete(key);
          this.request(rerun);
        }
      });
    this.inFlight.set(key, flight);
  }

  /** The staleness bound: rescan anything the event path has not touched recently. */
  private pollFloor(): void {
    this.syncWatches();
    const cutoff = this.clock.now() - this.pollIntervalMs;
    for (const target of this.targetsById.values()) {
      if (target.lastObservedAt > cutoff) continue;
      if (target.kind === 'repository') this.request({ kind: 'repository', id: target.id });
      else this.requestFullScan(target.id);
    }
  }
}

function fullScanRequest(
  target: ScanTarget,
  targetsById: ReadonlyMap<string, ScanTarget>
): ScanRequest {
  if (target.kind === 'worktree' && target.parentId !== null) {
    const parent = targetsById.get(target.parentId);
    if (parent?.kind === 'repository' && parent.observedStatus === 'present') {
      return { kind: 'repository', id: parent.id };
    }
  }
  return { kind: 'workspace', id: target.id, mode: 'full' };
}

/** Repository reconciliation subsumes full, full subsumes content, content subsumes refs. */
function mergeRequests(previous: ScanRequest | undefined, next: ScanRequest): ScanRequest {
  if (!previous) return next;
  if (previous.kind === 'repository' || next.kind === 'repository') {
    return { kind: 'repository', id: next.id };
  }
  for (const mode of ['full', 'content'] as const) {
    if (previous.mode === mode || next.mode === mode) {
      return { kind: 'workspace', id: next.id, mode };
    }
  }
  return next;
}

function workingTreeWatchKey(workspacePath: string): string {
  return `tree:${nativePathIdentityKey(workspacePath)}`;
}

function gitDirWatchKey(workspacePath: string): string {
  return `git:${nativePathIdentityKey(workspacePath)}`;
}
