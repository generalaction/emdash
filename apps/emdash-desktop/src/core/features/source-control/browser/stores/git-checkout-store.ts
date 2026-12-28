import {
  shortName,
  type CheckoutHeadState,
  type CheckoutStatusState,
  type GitChange,
} from '@emdash/core/runtimes/git/api';
import { err, isDeepEqual, ok } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { runWithTimeout, TimeoutError } from '@emdash/shared/scheduling';
import {
  cell,
  derived,
  observe,
  optimistic,
  pin,
  remote,
  snapshot,
  type Cell,
  type OptimisticView,
  type RemoteModel,
} from '@emdash/wire/state';
import { computed, makeObservable, observable, runInAction } from 'mobx';
import {
  getSourceControlClient,
  gitFilePath,
} from '@core/features/source-control/api/browser/client';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import type { ProviderAccountRef } from '@core/primitives/provider-accounts/api';
import { runLiveJob } from '@core/primitives/wire/api/run-live-job';
import { getPullRequestsRuntimeClient } from '@core/services/pull-requests/api/client';
import { getPrNumber } from '@core/services/pull-requests/api/repository';
import { sourceControlContract } from '../../api';
import {
  type CheckoutChangesState,
  emptyCheckoutChangesState,
  projectCheckoutChanges,
  reduceStageAll,
  reduceStageFiles,
  reduceUnstageAll,
  reduceUnstageFiles,
} from './checkout-changes-state';

const TOO_MANY_FILES_MSG = 'Too many files changed to display';
// A healthy checkout model emits status and head within a few seconds; a wait
// this long means the Git runtime is wedged, so surface an error the panel can
// show (with retry) instead of leaving the store in a permanent loading state.
const CHECKOUT_MODEL_STARTUP_TIMEOUT_MS = 30_000;
type CheckoutModel = typeof sourceControlContract.checkout.model;
type CheckoutRemote = RemoteModel<CheckoutModel>;
type CheckoutRemoteMember = ReturnType<CheckoutRemote>;
type PushedPullRequestHead = {
  repositoryUrl: string;
  headRepositoryUrl: string | null;
  headRefName: string | null;
};

export class GitCheckoutStore {
  private remote: CheckoutRemote | null = null;
  private model: CheckoutRemoteMember | null = null;
  private remoteScope: Scope | null = null;
  private startPromise: Promise<void> | null = null;
  private started = false;
  private syncError: string | null = null;
  /** Errors of the live states after startup; each clears with that state's next good value. */
  private statusError: string | null = null;
  private headError: string | null = null;
  private statusData: CheckoutStatusState | null = null;
  private headData: CheckoutHeadState | null = null;
  private changesMetadata: Cell<CheckoutChangesState> | null = null;
  private changesView: OptimisticView<CheckoutChangesState> | null = null;
  private changesRequest = 0;
  private refreshInFlight: Promise<void> | null = null;
  private refreshQueued: Promise<void> | null = null;
  private queuedRefreshMetadata: Cell<CheckoutChangesState> | null = null;
  /** Advanced by retry and dispose, so a refresh queued for an old binding never runs. */
  private refreshEpoch = 0;
  private stagedChanges: GitChange[] = [];
  private unstagedChanges: GitChange[] = [];
  private revision = 0;

  constructor(
    private readonly projectId: string,
    private readonly workspaceId: string,
    readonly workspacePath: string
  ) {
    makeObservable<
      GitCheckoutStore,
      | 'model'
      | 'syncError'
      | 'statusError'
      | 'headError'
      | 'statusData'
      | 'headData'
      | 'stagedChanges'
      | 'unstagedChanges'
      | 'revision'
    >(this, {
      model: observable.ref,
      syncError: observable,
      statusError: observable,
      headError: observable,
      statusData: observable.ref,
      headData: observable.ref,
      stagedChanges: observable.ref,
      unstagedChanges: observable.ref,
      revision: observable,
      fileChanges: computed,
      stagedFileChanges: computed,
      unstagedFileChanges: computed,
      totalLinesAdded: computed,
      totalLinesDeleted: computed,
      hasData: computed,
      isLoading: computed,
      error: computed,
      statusIssue: computed,
      isPublished: computed,
      upstreamGone: computed,
      remotesKnown: computed,
      remotesLoading: computed,
      aheadCount: computed,
      behindCount: computed,
      headTrackingSnapshot: computed,
      branchName: computed,
      headOid: computed,
      headKind: computed,
      headDisplay: computed,
      statusRevision: computed,
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.ensureStarted();
  }

  async retry(): Promise<void> {
    this.changesRequest += 1;
    this.resetRefreshes();
    const scope = this.remoteScope;
    const remote = this.remote;
    runInAction(() => {
      this.remoteScope = null;
      this.remote = null;
      this.model = null;
      this.startPromise = null;
      this.syncError = null;
      this.statusError = null;
      this.headError = null;
      this.statusData = null;
      this.headData = null;
      this.changesMetadata = null;
      this.changesView = null;
      this.stagedChanges = [];
      this.unstagedChanges = [];
    });
    try {
      await remote?.dispose();
    } finally {
      await scope?.dispose();
    }
    if (this.started) await this.ensureStarted();
  }

  dispose(): void {
    this.started = false;
    this.changesRequest += 1;
    this.resetRefreshes();
    const scope = this.remoteScope;
    const remote = this.remote;
    this.remoteScope = null;
    this.remote = null;
    this.model = null;
    this.statusData = null;
    this.headData = null;
    this.changesMetadata = null;
    this.changesView = null;
    void (async () => {
      try {
        await remote?.dispose();
      } finally {
        await scope?.dispose();
      }
    })();
  }

  get statusRevision(): number {
    return this.revision;
  }

  get fileChanges(): GitChange[] {
    const combined = new Map<string, GitChange>();
    for (const change of [...this.stagedChanges, ...this.unstagedChanges]) {
      const current = combined.get(change.path);
      combined.set(
        change.path,
        current
          ? {
              path: change.path,
              status: current.status === change.status ? change.status : 'modified',
              additions: current.additions + change.additions,
              deletions: current.deletions + change.deletions,
            }
          : change
      );
    }
    return [...combined.values()];
  }

  get stagedFileChanges(): GitChange[] {
    return this.stagedChanges;
  }

  get unstagedFileChanges(): GitChange[] {
    return this.unstagedChanges;
  }

  get totalLinesAdded(): number {
    return this.fileChanges.reduce((sum, change) => sum + change.additions, 0);
  }

  get totalLinesDeleted(): number {
    return this.fileChanges.reduce((sum, change) => sum + change.deletions, 0);
  }

  get hasData(): boolean {
    return this.model !== null;
  }

  get isLoading(): boolean {
    return !this.hasData && this.syncError === null;
  }

  /** Only a failed status read makes file membership unknown. Diff metadata is optional. */
  get statusIssue(): string | undefined {
    if (this.status?.kind === 'error' || this.statusError !== null) return 'Git status unavailable';
    if (this.status?.kind === 'too-many-files') return TOO_MANY_FILES_MSG;
    return undefined;
  }

  get error(): string | undefined {
    const status = this.status;
    if (this.statusError !== null) return this.statusError;
    if (status?.kind === 'too-many-files') return TOO_MANY_FILES_MSG;
    if (status?.kind === 'error') return status.message;
    return this.headError ?? this.syncError ?? undefined;
  }

  get branchName(): string | null {
    const head = this.head;
    return !head || head.kind === 'detached' ? null : shortName(head.ref);
  }

  get headOid(): string | null {
    const head = this.head;
    return head?.kind === 'branch' || head?.kind === 'detached' ? head.oid : null;
  }

  get headKind(): CheckoutHeadState['kind'] {
    return this.head?.kind ?? 'branch';
  }

  get headDisplay(): string | null {
    const head = this.head;
    if (!head) return null;
    return head.kind === 'detached' ? head.shortHash : shortName(head.ref);
  }

  /** False until the repository's remote list has actually been observed. */
  get remotesKnown(): boolean {
    const repository = getGitRepositoryStore(this.projectId);
    return repository !== undefined && repository.remotesObservation.kind !== 'unavailable';
  }

  /** True while the repository is still loading its initial remote snapshot. */
  get remotesLoading(): boolean {
    const repository = getGitRepositoryStore(this.projectId);
    return repository !== undefined && repository.loading;
  }

  get isPublished(): boolean {
    const head = this.head;
    if (!head || head.kind === 'detached') return false;
    return head.upstream.kind === 'remote';
  }

  /**
   * True when a push would recreate this branch's upstream: the branch tracks a same-named
   * remote branch that has no tracking ref, and pushes go to that same remote.
   *
   * The push remote is unknown while remotes load, and null for a deleted pinned remote or a
   * repository without remotes. A push then targets something else or fails, so none count.
   */
  get upstreamGone(): boolean {
    const head = this.head;
    if (head?.kind !== 'branch' || head.upstream.kind !== 'remote') return false;
    const { mergeRef, remote, tracking } = head.upstream;
    if (tracking.kind !== 'unresolved' || mergeRef !== head.ref) return false;
    return getGitRepositoryStore(this.projectId)?.pushRemote?.name === remote;
  }

  get aheadCount(): number {
    const head = this.head;
    return head &&
      head.kind !== 'detached' &&
      head.upstream.kind !== 'none' &&
      head.upstream.tracking.kind === 'resolved'
      ? head.upstream.tracking.ahead
      : 0;
  }

  get behindCount(): number {
    const head = this.head;
    return head &&
      head.kind !== 'detached' &&
      head.upstream.kind !== 'none' &&
      head.upstream.tracking.kind === 'resolved'
      ? head.upstream.tracking.behind
      : 0;
  }

  get headTrackingSnapshot(): {
    headOid: string | null;
    ahead: number | null;
    behind: number | null;
  } | null {
    const head = this.head;
    if (!head) return null;
    const tracking =
      head.kind !== 'detached' &&
      head.upstream.kind !== 'none' &&
      head.upstream.tracking.kind === 'resolved'
        ? head.upstream.tracking
        : null;
    return {
      headOid: head.kind === 'unborn' ? null : head.oid,
      ahead: tracking?.ahead ?? null,
      behind: tracking?.behind ?? null,
    };
  }

  async stageFiles(paths: string[]) {
    const { model, view } = await this.requireChangesMutation();
    return view.run(model.mutations.stage, { paths: paths.map(gitFilePath) }, reduceStageFiles);
  }

  async stageAllFiles() {
    const { model, view } = await this.requireChangesMutation();
    return view.run(model.mutations.stageAll, {}, reduceStageAll);
  }

  async unstageFiles(paths: string[]) {
    const { model, view } = await this.requireChangesMutation();
    return view.run(model.mutations.unstage, { paths: paths.map(gitFilePath) }, reduceUnstageFiles);
  }

  async unstageAllFiles() {
    const { model, view } = await this.requireChangesMutation();
    return view.run(model.mutations.unstageAll, {}, reduceUnstageAll);
  }

  async discardFiles(paths: string[]) {
    const model = await this.requireModel();
    return settleMutation(model.mutations.revert({ paths: paths.map(gitFilePath) }));
  }

  async discardAllFiles() {
    const model = await this.requireModel();
    return settleMutation(model.mutations.revertAll({}));
  }

  async commit(message: string) {
    const model = await this.requireModel();
    const result = await settleMutation(model.mutations.commit({ message }));
    return result.success ? ok() : err(result.error);
  }

  async push() {
    // No renderer-side pin decision: the main-process wire controller
    // refuses a stale pinned push remote for push/publish, whatever this
    // store has loaded. Here we only name the resolved remote, when known.
    const repository = getGitRepositoryStore(this.projectId);
    const client = await getSourceControlClient();
    const remote = repository?.pushRemote?.name;
    const pushedHead = this.pullRequestHead(repository);
    const result = await runLiveJob(sourceControlContract.checkout.push, client.checkout.push, {
      workspaceId: this.workspaceId,
      options: remote ? { remote } : undefined,
    });
    if (result.success) this.refreshPullRequestsAfterPush(pushedHead);
    return result;
  }

  async publishCurrentBranch(
    credentialAccount?: ProviderAccountRef,
    options: { remote?: string } = {}
  ) {
    const repository = getGitRepositoryStore(this.projectId);
    const remote = options.remote ?? repository?.pushRemote?.name;
    if (!remote) {
      const resolution = repository?.effectiveGitSettings?.pushRemote;
      return err({
        type: 'no_remote' as const,
        message:
          resolution?.provenance.kind === 'broken-setting'
            ? `Pinned push remote "${resolution.provenance.staleValue}" no longer exists.`
            : 'This repository has no git remotes.',
      });
    }
    const model = await this.requireModel();
    const client = await getSourceControlClient();
    const pushedHead = this.pullRequestHead(repository);
    const result = await runLiveJob(
      sourceControlContract.checkout.publish,
      client.checkout.publish,
      {
        workspaceId: this.workspaceId,
        remote,
        credentialAccount,
      }
    );
    if (result.success) {
      // The push went through. A failed reread of the head does not undo it, so it must
      // not turn the success into a failure; the live model catches up on its own.
      await model.states.head.refresh().catch(() => undefined);
      this.refreshPullRequestsAfterPush(pushedHead);
    }
    return result;
  }

  private pullRequestHead(
    repository: ReturnType<typeof getGitRepositoryStore>
  ): PushedPullRequestHead | null {
    if (!repository?.pullRequestRepositoryUrl) return null;
    return {
      repositoryUrl: repository.pullRequestRepositoryUrl,
      headRepositoryUrl: repository.canonicalPushRepositoryUrl,
      headRefName: this.branchName,
    };
  }

  private refreshPullRequestsAfterPush(head: PushedPullRequestHead | null): void {
    if (!head) return;
    void getPullRequestsRuntimeClient()
      .then(async (client) => {
        if (head.headRepositoryUrl && head.headRefName) {
          // Exact head identity avoids confusing same-named branches in different forks.
          // This is a local cache lookup, not another provider request.
          const result = await client.getPullRequestsForHead({
            repositoryUrl: head.repositoryUrl,
            headRepositoryUrl: head.headRepositoryUrl,
            headRefName: head.headRefName,
          });
          const openPrs = result.success
            ? result.data.prs.filter((pr) => pr.status === 'open')
            : [];
          const numbers = openPrs.map(getPrNumber);
          if (numbers.length > 0 && numbers.every((number) => number !== null)) {
            await Promise.all(
              [...new Set(numbers)].map((number) =>
                client.refreshPullRequest({
                  repositoryUrl: head.repositoryUrl,
                  number,
                  policy: 'force',
                })
              )
            );
            return;
          }
        }
        // Unknown heads (including closed-only matches) need open-PR discovery.
        await client.refreshRepository({ repositoryUrl: head.repositoryUrl, policy: 'force' });
      })
      .catch(() => {});
  }

  async pull() {
    const client = await getSourceControlClient();
    return runLiveJob(sourceControlContract.checkout.pull, client.checkout.pull, {
      workspaceId: this.workspaceId,
    });
  }

  private get status(): CheckoutStatusState | null {
    return this.statusData;
  }

  private get head(): CheckoutHeadState | null {
    return this.headData;
  }

  private ensureStarted(): Promise<void> {
    this.startPromise ??= this.bindRuntime();
    return this.startPromise;
  }

  private async requireModel(): Promise<CheckoutRemoteMember> {
    await this.ensureStarted();
    if (!this.model) throw new Error(this.syncError ?? 'Git checkout is unavailable');
    return this.model;
  }

  private async requireChangesMutation(): Promise<{
    model: CheckoutRemoteMember;
    view: OptimisticView<CheckoutChangesState>;
  }> {
    const model = await this.requireModel();
    const view = this.changesView;
    if (!view) throw new Error(this.syncError ?? 'Git checkout changes are unavailable');
    return { model, view };
  }

  private async bindRuntime(): Promise<void> {
    const scope = createScope({ label: `git-checkout-store:${this.workspaceId}` });
    let checkoutRemote: CheckoutRemote | null = null;
    try {
      const client = await getSourceControlClient();
      checkoutRemote = remote(sourceControlContract.checkout.model, client.checkout.model, {
        scope,
        lingerMs: 15_000,
      });
      const model = checkoutRemote({ workspaceId: this.workspaceId });
      const changesMetadata = cell(emptyCheckoutChangesState());
      const baseChanges = derived(() =>
        projectCheckoutChanges(snapshot(model.states.status).value, snapshot(changesMetadata).value)
      );
      const changesView = optimistic(baseChanges);
      observe(
        changesView,
        (current) => {
          runInAction(() => {
            this.stagedChanges = current.value?.staged ?? [];
            this.unstagedChanges = current.value?.unstaged ?? [];
          });
        },
        { scope }
      );
      pin(scope, Object.values(model.states));
      await runWithTimeout(
        () =>
          waitForCheckoutModel(model, scope, {
            setStatus: (status) => {
              const previous = this.statusData;
              this.statusData = status;
              this.revision += 1;
              if (statusNeedsDiffRefresh(previous, status)) {
                void this.refreshDiffMetadata(changesMetadata);
              }
            },
            setHead: (head) => {
              this.headData = head;
              this.revision += 1;
            },
            setStatusError: (error) => {
              this.statusError = error;
            },
            setHeadError: (error) => {
              this.headError = error;
            },
          }),
        { timeoutMs: CHECKOUT_MODEL_STARTUP_TIMEOUT_MS }
      );
      if (!this.started) {
        await checkoutRemote.dispose();
        await scope.dispose();
        return;
      }
      runInAction(() => {
        this.remote = checkoutRemote;
        this.remoteScope = scope;
        this.model = model;
        this.changesMetadata = changesMetadata;
        this.changesView = changesView;
        this.syncError = null;
      });
    } catch (error) {
      await checkoutRemote?.dispose();
      await scope.dispose();
      runInAction(() => {
        this.syncError =
          error instanceof TimeoutError
            ? 'Timed out waiting for Git status. The Git runtime may be unresponsive.'
            : error instanceof Error
              ? error.message
              : String(error);
      });
    }
  }

  /**
   * One refresh at a time: while one runs, later requests share a single queued run that
   * starts when it ends and reads the newest status then. A request never restarts the
   * run in flight.
   */
  private refreshDiffMetadata(
    metadata: Cell<CheckoutChangesState> | null = this.changesMetadata
  ): Promise<void> {
    if (this.refreshInFlight) {
      this.queuedRefreshMetadata = metadata;
      const epoch = this.refreshEpoch;
      this.refreshQueued ??= this.refreshInFlight.then(() => {
        if (epoch !== this.refreshEpoch) return;
        this.refreshQueued = null;
        const queued = this.queuedRefreshMetadata;
        this.queuedRefreshMetadata = null;
        return this.refreshDiffMetadata(queued);
      });
      return this.refreshQueued;
    }
    const run = this.runDiffMetadataRefresh(metadata)
      .catch((error: unknown) => {
        runInAction(() => {
          this.syncError = error instanceof Error ? error.message : String(error);
        });
      })
      .finally(() => {
        if (this.refreshInFlight === run) this.refreshInFlight = null;
      });
    this.refreshInFlight = run;
    return run;
  }

  /** Drops the run in flight and the queued one: a new binding starts its own. */
  private resetRefreshes(): void {
    this.refreshEpoch += 1;
    this.refreshInFlight = null;
    this.refreshQueued = null;
    this.queuedRefreshMetadata = null;
  }

  private async runDiffMetadataRefresh(metadata: Cell<CheckoutChangesState> | null): Promise<void> {
    if (!metadata || !this.started) return;
    const status = this.status;
    if (!status || status.kind !== 'ok') {
      metadata.set(emptyCheckoutChangesState());
      return;
    }
    const request = ++this.changesRequest;
    const client = await getSourceControlClient();
    const selector = { workspaceId: this.workspaceId };
    const [stagedResult, unstagedResult] = await Promise.all([
      client.checkout.getChangedFiles({ ...selector, target: { kind: 'staged-vs-head' } }),
      client.checkout.getChangedFiles({ ...selector, target: { kind: 'working-vs-index' } }),
    ]);
    if (request !== this.changesRequest || !this.started) return;
    if (!stagedResult.success || !unstagedResult.success) {
      runInAction(() => {
        this.syncError = 'Failed to load changed files';
      });
      return;
    }

    const enriched = projectCheckoutChanges(status, {
      staged: stagedResult.data.files,
      unstaged: unstagedResult.data.files,
    });
    if (request !== this.changesRequest || !this.started) return;
    metadata.set(enriched);
    runInAction(() => {
      this.syncError = null;
    });
  }
}

/**
 * Whether a status snapshot can change the diff metadata. Tracked changes always refresh:
 * their numstat counts can move while their status entry (still "modified") stays the
 * same. Without tracked changes on either side there is nothing to refresh: untracked
 * entries and their counts are projected from status itself. The summary answers both in
 * O(1); the deep comparison only runs when tracked changes have just gone away.
 */
export function statusNeedsDiffRefresh(
  previous: CheckoutStatusState | null,
  next: CheckoutStatusState
): boolean {
  if (!previous) return true;
  if (hasTrackedChanges(next)) return true;
  if (!hasTrackedChanges(previous) && previous.kind === next.kind) return false;
  return !isDeepEqual(previous, next);
}

function hasTrackedChanges(status: CheckoutStatusState): boolean {
  if (status.kind !== 'ok') return false;
  const { staged, unstaged, conflicted } = status.summary;
  return staged + unstaged + conflicted > 0;
}

async function settleMutation<
  Invocation extends Promise<{ result: { success: boolean }; settled: Promise<void> }>,
>(invocationPromise: Invocation): Promise<Awaited<Invocation>['result']> {
  const invocation = await invocationPromise;
  if (invocation.result.success) await invocation.settled;
  return invocation.result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function waitForCheckoutModel(
  model: CheckoutRemoteMember,
  scope: Scope,
  handlers: {
    setStatus(status: CheckoutStatusState): void;
    setHead(head: CheckoutHeadState): void;
    /** Report a live error once the model has started, and null when the state is good again. */
    setStatusError(error: string | null): void;
    setHeadError(error: string | null): void;
  }
): Promise<void> {
  return new Promise((resolve, reject) => {
    let resolved = false;
    let hasStatus = false;
    let hasHead = false;
    const publishReady = () => {
      if (!hasStatus || !hasHead || resolved) return;
      resolved = true;
      resolve();
    };

    observe(
      model.states.status,
      (current) => {
        runInAction(() => {
          if (current.status === 'error') {
            if (resolved) handlers.setStatusError(errorMessage(current.error));
            else reject(current.error);
            return;
          }
          // Loading again after an error still carries the old value.
          if (current.status !== 'loading') handlers.setStatusError(null);
          if (!current.value) return;
          handlers.setStatus(current.value);
          hasStatus = true;
          publishReady();
        });
      },
      { scope }
    );
    observe(
      model.states.head,
      (current) => {
        runInAction(() => {
          if (current.status === 'error') {
            if (resolved) handlers.setHeadError(errorMessage(current.error));
            else reject(current.error);
            return;
          }
          if (current.status !== 'loading') handlers.setHeadError(null);
          if (!current.value) return;
          handlers.setHead(current.value);
          hasHead = true;
          publishReady();
        });
      },
      { scope }
    );
  });
}
