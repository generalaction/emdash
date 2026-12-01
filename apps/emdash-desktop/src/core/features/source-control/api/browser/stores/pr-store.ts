import { normalizeDiffTarget, type GitChange } from '@emdash/core/runtimes/git/api';
import type { UpdateWorktreeError } from '@emdash/core/runtimes/workspace-registry/api';
import type { RuntimeResolveError } from '@emdash/core/services/runtime-broker/api';
import type { PullRequest, PullRequestMergeOptions } from '@emdash/plugins/pull-requests/schemas';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { remote } from '@emdash/wire/state';
import { comparer, makeAutoObservable, observable, reaction, runInAction } from 'mobx';
import {
  asAvailableProject,
  getProjectStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import type { ProjectHostObservation } from '@core/features/projects/api/host-observation';
import {
  checkoutSelector,
  getSourceControlClient,
} from '@core/features/source-control/api/browser/client';
import type { GitRepositoryStore } from '@core/features/source-control/api/browser/stores/git-repository-store';
import type { TaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-pr-association-store';
import { formatFetchErrorDetail } from '@core/features/source-control/api/git-error-messages';
import { getWorkspaceRegistryWireClient } from '@core/features/workspaces/api/browser/client';
import { Resource } from '@core/primitives/async-resource/browser/resource';
import { commitRef, mergeBaseRange } from '@core/primitives/git/api';
import { projectHostRef } from '@core/primitives/projects/api';
import { captureTelemetry } from '@core/primitives/telemetry/browser/telemetry-client';
import { observeReadableInAction } from '@core/primitives/wire/browser/mobx-readable';
import { compilePrUpdateInstruction } from '@core/primitives/workspaces/api';
import { prHeadRef } from '@core/primitives/workspaces/api/pr-source-refs';
import {
  getPrNumber,
  pullRequestErrorMessage,
  selectCurrentPr,
  type PrCheckoutDrift,
} from '@core/services/pull-requests/api';
import { getPullRequestsRuntimeClient } from '@core/services/pull-requests/api/client';
import { pullRequestsContract } from '@core/services/pull-requests/api/contract';
import type { PullRequestDetails } from '@core/services/pull-requests/api/schemas';
import type { GitCheckoutStore } from '../../../browser/stores/git-checkout-store';

/**
 * Callers read a PR from different sources (the details snapshot, the task's
 * association), which disagree on commit ids for a while after a push. Two entries
 * per PR let both read their own without evicting each other.
 */
const MAX_FILE_LISTS_PER_PR = 2;
/** Backstop across PRs; entries for PRs the task no longer shows are also disposed. */
const MAX_FILE_LISTS = 8;
/** Bounds the record of attempted network fetches (one per PR url and commit ids). */
const MAX_FALLBACK_RECORDS = 64;

/** An attempted network fetch for a PR's commits; `error` is set when it failed. */
type PrFilesFallback = { error: string | null };

function prFilesKey(pr: PullRequest): string {
  return `${pr.url}\0${pr.baseRefOid}\0${pr.headRefOid}`;
}

export type MergeResult = { success: true } | { success: false; error: string };

export class PrStore {
  details: PullRequestDetails | null = null;
  private readonly _scope = createScope({ label: 'pr-store' });
  private _detailsScope: Scope | null = null;
  /** File lists by PR url and commit ids, least recently used first. */
  private readonly _prFiles = new Map<string, { url: string; resource: Resource<GitChange[]> }>();
  /**
   * Network fetches already made, by PR url and commit ids. Kept apart from the file
   * lists so evicting or recreating a list never re-arms the fetch; only retryFiles()
   * and dispose() clear it.
   */
  private readonly _prFilesFallbacks = new Map<string, PrFilesFallback>();
  private readonly _fetchedPrRefs = new Set<number>();
  private readonly _cleaningPrRefs = new Set<number>();
  private readonly _cleanedPrRefs = new Set<number>();
  private _disposed = false;

  constructor(
    private readonly projectId: string,
    private readonly workspaceId: string,
    private readonly gitRepositoryStore: GitRepositoryStore,
    private readonly gitCheckoutStore: GitCheckoutStore,
    private readonly associationStore: TaskPrAssociationStore
  ) {
    makeAutoObservable<
      this,
      | '_scope'
      | '_detailsScope'
      | '_prFiles'
      | '_prFilesFallbacks'
      | '_fetchedPrRefs'
      | '_cleaningPrRefs'
      | '_cleanedPrRefs'
      | '_disposed'
    >(this, {
      details: observable.ref,
      _scope: false,
      _detailsScope: false,
      // Caches filled during render; each resource carries its own observable state.
      // Kept plain so MobX does not clone their entries.
      _prFiles: false,
      _prFilesFallbacks: false,
      _fetchedPrRefs: false,
      _cleaningPrRefs: false,
      _cleanedPrRefs: false,
      _disposed: false,
    });
    // Unobserved file lists stop polling but their ref-event reaction stays live, so
    // drop the lists of PRs the task no longer shows. Skipped while the association
    // is still unknown, and only when the set of PR urls changes.
    this._scope.add(
      reaction(
        () =>
          this.associationStore.state.kind === 'unknown'
            ? null
            : this.pullRequests.map((pr) => pr.url).sort(),
        (urls) => {
          if (urls === null) return;
          const shown = new Set(urls);
          for (const [key, entry] of this._prFiles) {
            if (shown.has(entry.url)) continue;
            entry.resource.dispose();
            this._prFiles.delete(key);
          }
        },
        { equals: comparer.structural }
      )
    );
    this._scope.add(
      reaction(
        () =>
          this.pullRequests.map((pr) => ({
            url: pr.url,
            prNumber: getPrNumber(pr),
            status: pr.status,
          })),
        (current, previous) => {
          for (const { prNumber, status } of current) {
            if (prNumber !== null && (status === 'merged' || status === 'closed')) {
              void this._deletePrRef(prNumber);
            }
          }
          for (const { url, prNumber } of previous ?? []) {
            if (
              prNumber !== null &&
              this._fetchedPrRefs.has(prNumber) &&
              !current.some((entry) => entry.url === url)
            ) {
              void this._deletePrRef(prNumber);
            }
          }
        },
        { fireImmediately: true, equals: comparer.structural }
      )
    );
  }

  bindDetails(interest: () => { visible: boolean; comments: boolean }): void {
    this._scope.add(
      reaction(
        () => {
          const demand = interest();
          const pr = demand.visible ? this.currentPr : undefined;
          const number = pr ? getPrNumber(pr) : null;
          return pr && number !== null
            ? { repositoryUrl: pr.repositoryUrl, number, comments: demand.comments }
            : null;
        },
        (key) => {
          void this._detailsScope?.dispose();
          this._detailsScope = null;
          this.details = null;
          if (!key || this._scope.disposed) return;
          const scope = this._scope.child('displayed-pr');
          this._detailsScope = scope;
          void getPullRequestsRuntimeClient()
            .then((client) => {
              if (scope.disposed) return;
              const model = remote(pullRequestsContract.details, client.details, { scope });
              observeReadableInAction(
                model(key).states.state,
                (state) => {
                  if (scope.disposed) return;
                  if (state.status === 'error') this.setDetailsError(state.error);
                  else if (state.value) this.details = state.value;
                },
                { scope }
              );
            })
            .catch((error) => {
              if (!scope.disposed) runInAction(() => this.setDetailsError(error));
            });
        },
        { fireImmediately: true, equals: comparer.structural }
      )
    );
  }

  private setDetailsError(error: unknown): void {
    this.details = {
      ...(this.details ?? { pr: null, comments: [], commentsFetchedAt: null }),
      refreshing: false,
      stale: true,
      errors: { metadata: { type: 'refresh_failed', message: String(error) } },
    };
  }

  get pullRequests(): readonly PullRequest[] {
    return this.associationStore.pullRequests;
  }

  get pullRequestsObservation(): ProjectHostObservation<readonly PullRequest[]> {
    const association = this.associationStore.state;
    return this.gitRepositoryStore.observeHost(
      association.kind !== 'unknown'
        ? {
            kind: 'observed',
            value: this.associationStore.pullRequests,
            observedAt: association.observedAt,
          }
        : { kind: 'never-observed' }
    );
  }

  get currentPr(): PullRequest | undefined {
    return selectCurrentPr(this.pullRequests);
  }

  /**
   * Checkout drift vs the current PR's cached head (pr-workspace-model spec,
   * Staleness), derived by the task-PR sync coordinator; unknown until derived.
   */
  get checkoutDrift(): PrCheckoutDrift {
    return this.associationStore.checkoutDrift;
  }

  /**
   * The manual "Update now" verb (pr-workspace-model spec, Staleness): compiles the
   * `{ remote, sourceRef }` instruction from the current PR association and the
   * project's base remote, and invokes the registry-owned fast-forward through the
   * workspace wire API — never reading workspace config or host record fields, so
   * pre-model workspaces update too. Guard refusals (dirty worktree, active
   * sessions, diverged branch) come back as readable messages; after a success the
   * host's post-update scan feeds observation and the drift state returns to
   * in-sync on the next derivation.
   */
  async updatePrCheckout(): Promise<MergeResult> {
    const pr = this.currentPr;
    if (!pr) return { success: false, error: 'No pull request is associated with this task' };
    const baseRemote = this.gitRepositoryStore.baseRemote;
    if (baseRemote === null) {
      return { success: false, error: 'This repository has no git remotes to fetch the PR from' };
    }
    const instruction = compilePrUpdateInstruction(pr, { baseRemote: baseRemote.name });
    if (!instruction) return { success: false, error: 'Could not determine the PR number' };
    const project = asAvailableProject(getProjectStore(this.projectId));
    if (!project) return { success: false, error: 'The project is not available' };

    const client = await getWorkspaceRegistryWireClient();
    const result = await client.updateWorktree({
      host: projectHostRef(project.project),
      workspaceId: this.workspaceId,
      remote: instruction.remote,
      sourceRef: instruction.sourceRef,
    });
    if (!result.success) {
      return { success: false, error: describeUpdateCheckoutError(result.error) };
    }
    return { success: true };
  }

  getFiles(pr: PullRequest): Resource<GitChange[]> {
    const key = prFilesKey(pr);
    const existing = this._prFiles.get(key);
    if (existing) {
      // Most recently used last.
      this._prFiles.delete(key);
      this._prFiles.set(key, existing);
      return existing.resource;
    }
    const sameUrl = [...this._prFiles].filter(([, entry]) => entry.url === pr.url);
    // Make room for the new entry: the oldest beyond each bound, least recently used first.
    const overflow = (count: number, max: number) => Math.max(0, count - max + 1);
    const stale = new Map([
      ...sameUrl.slice(0, overflow(sameUrl.length, MAX_FILE_LISTS_PER_PR)),
      ...[...this._prFiles].slice(0, overflow(this._prFiles.size, MAX_FILE_LISTS)),
    ]);
    for (const [staleKey, entry] of stale) {
      entry.resource.dispose();
      this._prFiles.delete(staleKey);
    }
    const resource = new Resource<GitChange[]>(
      () => this._fetchPrFiles(pr, key),
      [
        { kind: 'poll', intervalMs: 60_000, pauseWhenHidden: true, demandGated: true },
        {
          kind: 'event',
          subscribe: (handler) =>
            reaction(
              () => [
                this.gitCheckoutStore.headOid,
                this.gitCheckoutStore.branchName,
                this.gitRepositoryStore.branches.map((branch) => branch.oid).join(':'),
              ],
              () => handler(),
              // Each ref refresh yields new arrays; reload only when an id changed.
              { equals: comparer.structural }
            ),
          onEvent: 'reload',
          debounceMs: 500,
        },
      ]
    );
    this._prFiles.set(key, { url: pr.url, resource });
    resource.start();
    return resource;
  }

  /** Allow one more network fetch for a PR whose files could not be loaded, and reload. */
  retryFiles(pr: PullRequest): void {
    const key = prFilesKey(pr);
    const entry = this._prFiles.get(key);
    // A retry while one is running would queue a second full network fetch.
    if (!entry || entry.resource.loading) return;
    this._prFilesFallbacks.delete(key);
    entry.resource.invalidate();
  }

  async mergePr(id: string, options: PullRequestMergeOptions): Promise<MergeResult> {
    const pr = this.pullRequests.find((p) => p.url === id);
    if (!pr) {
      captureTelemetry('pr_merged', {
        strategy: options.strategy,
        bypass_requirements: options.bypassRequirements ?? false,
        success: false,
        error_type: 'pr_not_found',
        project_id: this.projectId,
        task_id: this.workspaceId,
      });
      return { success: false, error: 'Pull request not found' };
    }

    const prNumber = getPrNumber(pr);
    if (!prNumber)
      return {
        success: false,
        error:
          pr.provider === 'gitlab'
            ? 'Could not determine MR number'
            : 'Could not determine PR number',
      };

    const client = await getPullRequestsRuntimeClient();
    const result = await client.mergePullRequest({
      repositoryUrl: pr.repositoryUrl,
      number: prNumber,
      options,
    });
    if (result.success) {
      captureTelemetry('pr_merged', {
        strategy: options.strategy,
        bypass_requirements: options.bypassRequirements ?? false,
        success: true,
        project_id: this.projectId,
        task_id: this.workspaceId,
      });
      return { success: true };
    }

    captureTelemetry('pr_merged', {
      strategy: options.strategy,
      bypass_requirements: options.bypassRequirements ?? false,
      success: false,
      error_type: 'merge_failed',
      project_id: this.projectId,
      task_id: this.workspaceId,
    });
    return { success: false, error: pullRequestErrorMessage(result.error) };
  }

  async markReadyForReview(id: string): Promise<void> {
    const pr = this.pullRequests.find((p) => p.url === id);
    if (!pr) return;
    const prNumber = getPrNumber(pr);
    if (!prNumber) return;
    const client = await getPullRequestsRuntimeClient();
    const result = await client.markReadyForReview({
      repositoryUrl: pr.repositoryUrl,
      number: prNumber,
    });
    if (!result.success) throw new Error(pullRequestErrorMessage(result.error));
  }

  /** Refresh request metadata and checks from its provider. */
  refresh(id: string): void {
    const pr = this.pullRequests.find((p) => p.url === id);
    if (!pr) return;

    const prNumber = getPrNumber(pr);
    if (prNumber) {
      void getPullRequestsRuntimeClient()
        .then(async (client) => {
          await client.refreshPullRequest({
            repositoryUrl: pr.repositoryUrl,
            number: prNumber,
            comments: true,
            policy: 'force',
          });
        })
        .catch(() => {});
    }
  }

  dispose(): void {
    this._disposed = true;
    void this._scope.dispose();
    this.details = null;
    for (const entry of this._prFiles.values()) entry.resource.dispose();
    this._prFiles.clear();
    this._prFilesFallbacks.clear();
    for (const prNumber of this._fetchedPrRefs) void this._deletePrRef(prNumber);
    this._fetchedPrRefs.clear();
  }

  private async _fetchPrFiles(pr: PullRequest, key: string): Promise<GitChange[]> {
    const baseRef = commitRef(pr.baseRefOid);
    const headRef = commitRef(pr.headRefOid);
    const range = mergeBaseRange(baseRef, headRef);

    const tryRange = async (): Promise<GitChange[] | null> => {
      const client = await getSourceControlClient();
      const result = await client.checkout.getChangedFiles({
        ...checkoutSelector(this.workspaceId),
        target: normalizeDiffTarget(range),
      });
      if (!result.success) return null;
      const changes = result.data.files;
      const expectedChangedFiles = pr.changedFiles;
      if (changes.length === 0 && expectedChangedFiles !== 0) return null;
      if (
        expectedChangedFiles != null &&
        expectedChangedFiles > 0 &&
        changes.length > expectedChangedFiles * 2
      ) {
        return null;
      }
      return changes;
    };

    const first = await tryRange();
    if (first) return first;

    // Without a base remote there is nothing to fetch the PR from — an
    // honest skip instead of a fabricated remote name.
    const baseRemote = this.gitRepositoryStore.baseRemote;
    if (baseRemote === null) return [];
    // One automatic network fetch per PR url and commit ids: later reloads only
    // re-read local git, so a fetch that keeps failing cannot loop.
    const attempted = this._prFilesFallbacks.get(key);
    if (attempted) {
      if (attempted.error !== null) throw new Error(attempted.error);
      return [];
    }
    const fallback: PrFilesFallback = { error: null };
    this._recordFallback(key, fallback);

    const prNumber = getPrNumber(pr);
    let fetched = await this.gitRepositoryStore.fetchRemote();
    if (fetched.success && prNumber !== null && prNumber > 0) {
      // The forge's PR ref lives on the base remote for fork PRs too. Fetch it into a
      // ref nobody checks out: git refuses to fetch into a checked-out branch, and a
      // local branch named after the PR head may be the user's own. `+` forces only
      // that ref; --no-tags keeps the fetch from creating or moving local tags.
      fetched = await this.gitRepositoryStore.fetchRemote(undefined, {
        refspec: `+${prHeadRef(prNumber, pr.provider)}:refs/emdash/pr/${prNumber}/head`,
        noTags: true,
      });
      if (fetched.success) {
        this._cleanedPrRefs.delete(prNumber);
        this._fetchedPrRefs.add(prNumber);
        const currentPr = this.pullRequests.find((candidate) => candidate.url === pr.url);
        if (
          this._disposed ||
          !currentPr ||
          currentPr.status === 'merged' ||
          currentPr.status === 'closed'
        ) {
          void this._deletePrRef(prNumber);
        }
      }
    }

    const retry = await tryRange();
    if (retry) return retry;
    if (!fetched.success) {
      const kind = pr.provider === 'gitlab' ? 'merge request' : 'pull request';
      fallback.error = `Could not fetch the ${kind}: ${formatFetchErrorDetail(fetched.error)}`;
      throw new Error(fallback.error);
    }
    return [];
  }

  private _recordFallback(key: string, fallback: PrFilesFallback): void {
    this._prFilesFallbacks.set(key, fallback);
    for (const oldest of this._prFilesFallbacks.keys()) {
      if (this._prFilesFallbacks.size <= MAX_FALLBACK_RECORDS) break;
      this._prFilesFallbacks.delete(oldest);
    }
  }

  private async _deletePrRef(prNumber: number): Promise<void> {
    if (this._cleanedPrRefs.has(prNumber) || this._cleaningPrRefs.has(prNumber)) return;
    this._cleaningPrRefs.add(prNumber);
    try {
      const result = await this.gitRepositoryStore.deletePrRef(prNumber);
      if (result.success) {
        this._cleanedPrRefs.add(prNumber);
        this._fetchedPrRefs.delete(prNumber);
      }
    } catch {
      // Cleanup is best-effort; leave uncleaned so a later transition or dispose can retry.
    } finally {
      this._cleaningPrRefs.delete(prNumber);
    }
  }
}

/** Each host guard refusal keeps its own distinct, actionable message. */
function describeUpdateCheckoutError(error: UpdateWorktreeError | RuntimeResolveError): string {
  switch (error.type) {
    case 'worktree-dirty':
      return 'The checkout has uncommitted changes — commit or stash them first.';
    case 'workspace-active':
      return 'The workspace has active sessions — stop them before updating.';
    case 'diverged':
      return 'The checkout has local commits the PR head lacks — resolve manually.';
    case 'stage-failed':
      return error.message;
    case 'workspace-not-found':
    case 'not-a-worktree':
    case 'workspace-missing':
      return 'The workspace is not an updatable worktree.';
    case 'host-unavailable':
    case 'not-configured':
    case 'host-identity-lost':
      return error.message;
  }
}
