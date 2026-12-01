import { isDeepEqual } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { observe, remote, type RemoteModel } from '@emdash/wire/state';
import { comparer, reaction, toJS } from 'mobx';
import type { GitRepositoryStore } from '@core/features/source-control/api/browser/stores/git-repository-store';
import { getTaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import { gitCheckoutStoreToken } from '@core/features/source-control/contributions/browser/workspace-store-tokens';
import type { TaskManagerStore } from '@core/features/tasks/api/browser/stores/task-manager';
import type { TaskStore } from '@core/features/tasks/api/browser/stores/task-store';
import { workspaceRegistry } from '@core/features/workspaces/api/browser/stores/workspace-registry';
import type { Task, WorkspaceObservedPrFacts } from '@core/primitives/tasks/api';
import {
  getPrNumber,
  pullRequestsContract,
  selectCurrentPr,
} from '@core/services/pull-requests/api';
import {
  getPullRequestsRuntimeClient,
  type PullRequestsRuntimeClient,
} from '@core/services/pull-requests/api/client';
import { derivePrAssociation } from './derive-pr-association';
import { derivePrCheckoutDrift, type PrDriftObservedFacts } from './derive-pr-checkout-drift';

export class TaskPrSyncCoordinator {
  private readonly scope = createScope({ label: 'task-pr-sync-coordinator' });
  private syncScope: Scope | null = null;
  private syncRemotePromise: Promise<RemoteModel<typeof pullRequestsContract.syncState>> | null =
    null;
  private generation = 0;
  private readonly reloadGenerations = new WeakMap<TaskStore, number>();
  /** The PR cache's last-sync stamp for the watched repository ("as of last sync"). */
  private lastSyncedAt: number | null = null;
  private readonly disposeGitHeadReaction: () => void;
  private readonly disposeRepositoryReaction: () => void;
  private readonly disposeHiddenPrRefCleanupReaction: () => void;
  private readonly cleaningPrRefs = new Set<number>();
  private readonly cleanedPrRefs = new Set<number>();

  constructor(
    private readonly tasks: TaskManagerStore,
    private readonly repository: GitRepositoryStore
  ) {
    // Association and drift inputs: the checkout store's live head plus the mirror's
    // association facts (breadcrumb, upstream, branch) and fallback git facts —
    // observation changes must re-derive even when the local checkout never moved
    // (e.g. the host scan delivers a breadcrumb or sees the follow move the head).
    this.disposeGitHeadReaction = reaction(
      () =>
        [...tasks.tasks.values()].filter(isRegistered).map((store) => {
          const git = getTaskGitCheckoutStore(store);
          const checkout = git?.headTrackingSnapshot;
          const observed = store.workspaceObservedPr;
          return [
            store.workspaceId,
            (store.data as Task).workspaceId ?? '',
            store.workspaceObservedStatus ?? '',
            git?.branchName ?? '',
            checkout?.headOid ?? '',
            checkout?.ahead ?? '',
            checkout?.behind ?? '',
            observed?.branch ?? '',
            observed?.prBreadcrumb ?? '',
            observed?.upstream?.mergeRef ?? '',
            observed?.upstream?.remoteUrl ?? '',
            observed?.headOid ?? '',
            observed?.ahead ?? '',
            observed?.behind ?? '',
          ].join(':');
        }),
      () => this.reloadAll()
    );
    this.disposeRepositoryReaction = reaction(
      () => [repository.pullRequestRepositoryUrl, repository.canonicalPushRepositoryUrl] as const,
      ([repositoryUrl]) => {
        void this.watchSync(repositoryUrl);
        this.reloadAll();
      },
      { fireImmediately: true }
    );
    // Clean up hidden refs/emdash/pr/<n>/head refs when a PR merges or closes, or
    // when no task in the project still associates with a previously shown PR.
    // Deliberately does not run on project/app dispose.
    this.disposeHiddenPrRefCleanupReaction = reaction(
      () => {
        const statuses = new Map<number, string>();
        for (const store of tasks.tasks.values()) {
          for (const pr of getTaskPrAssociationStore(store).pullRequests) {
            const prNumber = getPrNumber(pr);
            if (prNumber === null) continue;
            const existing = statuses.get(prNumber);
            if (!existing || pr.status === 'merged' || pr.status === 'closed') {
              statuses.set(prNumber, pr.status);
            }
          }
        }
        return [...statuses.entries()].sort((a, b) => a[0] - b[0]);
      },
      (current, previous) => {
        const currentNumbers = new Set<number>();
        for (const [prNumber, status] of current) {
          currentNumbers.add(prNumber);
          if (status === 'merged' || status === 'closed') {
            void this.deleteHiddenPrRef(prNumber);
          } else {
            this.cleanedPrRefs.delete(prNumber);
          }
        }
        for (const [prNumber] of previous ?? []) {
          if (!currentNumbers.has(prNumber)) {
            void this.deleteHiddenPrRef(prNumber);
          }
        }
      },
      { fireImmediately: true, equals: comparer.structural }
    );
  }

  dispose(): void {
    this.generation++;
    void this.syncScope?.dispose();
    this.syncScope = null;
    void this.scope.dispose();
    this.disposeGitHeadReaction();
    this.disposeRepositoryReaction();
    this.disposeHiddenPrRefCleanupReaction();
  }

  private async deleteHiddenPrRef(prNumber: number): Promise<void> {
    if (this.cleanedPrRefs.has(prNumber) || this.cleaningPrRefs.has(prNumber)) return;
    if (typeof this.repository.deletePrRef !== 'function') return;
    this.cleaningPrRefs.add(prNumber);
    try {
      const result = await this.repository.deletePrRef(prNumber);
      if (result.success) {
        this.cleanedPrRefs.add(prNumber);
      }
    } catch {
      // Cleanup is best-effort; leave uncleaned so a later transition can retry.
    } finally {
      this.cleaningPrRefs.delete(prNumber);
    }
  }

  private reloadAll(): void {
    for (const store of this.tasks.tasks.values()) {
      if (isRegistered(store)) void this.reloadTask(store);
    }
  }

  /**
   * Re-derives the task's PR association from observed facts, validated against the
   * PR cache on this read (pr-workspace-model spec, Association): breadcrumb, then
   * gh-convention recognition, then exact repository/ref head matching. Cache lookup
   * failures keep the current association; the next observation or sync re-derives.
   *
   * The checkout-drift state (spec, Staleness) is derived on the same read: the
   * live checkout head joined with the associated PR's cached head OID (falling
   * back to the registry mirror until the live model emits), stamped with the
   * cache's last-sync time.
   */
  private async reloadTask(store: TaskStore): Promise<void> {
    if (!isRegistered(store)) return;
    const reloadGeneration = (this.reloadGenerations.get(store) ?? 0) + 1;
    this.reloadGenerations.set(store, reloadGeneration);
    const repositoryUrl = this.repository.pullRequestRepositoryUrl;
    const fallbackHeadRepositoryUrl = this.repository.canonicalPushRepositoryUrl;
    // Missing repository context prevents a refresh; it does not prove that the
    // task's last-known PR stopped existing.
    if (!repositoryUrl) return;
    const association = getTaskPrAssociationStore(store);
    const inputs = associationInputs(store);
    // With no checkout evidence, there is nothing authoritative that can supersede
    // the task's last-known association.
    if (inputs.observed === null && inputs.checkoutBranch === null) return;

    let prs: Task['prs'];
    try {
      const client = await getPullRequestsRuntimeClient();
      prs = await derivePrAssociation({
        observed: inputs.observed,
        checkoutBranch: inputs.checkoutBranch,
        fallbackHeadRepositoryUrl,
        lookups: cacheLookups(client, repositoryUrl),
      });
    } catch {
      return;
    }
    // Drop stale results: another reload owns the write when the inputs moved.
    if (this.reloadGenerations.get(store) !== reloadGeneration) return;
    if (this.repository.pullRequestRepositoryUrl !== repositoryUrl) return;
    if (this.repository.canonicalPushRepositoryUrl !== fallbackHeadRepositoryUrl) return;
    if (!isDeepEqual(associationInputs(store), inputs)) return;
    // Drift is derived against the PR the panel renders (selectCurrentPr).
    const drift = derivePrCheckoutDrift({
      checkout: inputs.checkout,
      observed: inputs.observed,
      pr: selectCurrentPr(prs) ?? null,
      syncedAt: this.lastSyncedAt,
    });
    if (!isRegistered(store)) return;
    association.setAssociation(prs, drift);
  }

  private async watchSync(repositoryUrl: string | null): Promise<void> {
    const generation = ++this.generation;
    void this.syncScope?.dispose();
    this.syncScope = null;
    this.lastSyncedAt = null;
    if (!repositoryUrl) return;

    const syncRemote = await this.getSyncRemote();
    if (generation !== this.generation) return;
    const syncScope = this.scope.child(`sync:${repositoryUrl}`);
    this.syncScope = syncScope;
    let previousRevision: number | undefined;
    const member = syncRemote({ repositoryUrl });
    observe(
      member.states.state,
      (state) => {
        const value = state.value;
        if (value?.lastSyncedAt !== undefined) this.lastSyncedAt = value.lastSyncedAt;
        if (value?.revision === undefined || value.revision === previousRevision) {
          return;
        }
        previousRevision = value.revision;
        this.reloadAll();
      },
      { scope: syncScope }
    );
  }

  private getSyncRemote(): Promise<RemoteModel<typeof pullRequestsContract.syncState>> {
    this.syncRemotePromise ??= getPullRequestsRuntimeClient().then((client) =>
      remote(pullRequestsContract.syncState, client.syncState, {
        scope: this.scope,
        lingerMs: 15_000,
      })
    );
    return this.syncRemotePromise;
  }
}

function getTaskGitCheckoutStore(store: TaskStore) {
  return store.workspaceId
    ? workspaceRegistry.get(store.workspaceId)?.get(gitCheckoutStoreToken)
    : undefined;
}

function isRegistered(store: TaskStore): boolean {
  return store.state !== 'unregistered';
}

type AssociationInputs = {
  checkout: PrDriftObservedFacts | null;
  observed: WorkspaceObservedPrFacts | null;
  checkoutBranch: string | null;
};

function associationInputs(store: TaskStore): AssociationInputs {
  const git = getTaskGitCheckoutStore(store);
  return {
    checkout: toJS(git?.headTrackingSnapshot ?? null),
    observed: toJS(store.workspaceObservedPr),
    checkoutBranch: git?.branchName ?? null,
  };
}

/** Cache reads for the derivation; failed lookups reject so the reload aborts. */
function cacheLookups(client: PullRequestsRuntimeClient, repositoryUrl: string) {
  return {
    async byUrl(url: string) {
      const result = await client.getPullRequestByUrl({ repositoryUrl, url });
      if (!result.success) throw new Error(`PR cache lookup failed: ${result.error.type}`);
      return result.data.pr;
    },
    async byHead(head: { repositoryUrl: string; refName: string }) {
      const result = await client.getPullRequestsForHead({
        repositoryUrl,
        headRepositoryUrl: head.repositoryUrl,
        headRefName: head.refName,
      });
      if (!result.success) throw new Error(`PR cache lookup failed: ${result.error.type}`);
      return result.data.prs;
    },
  };
}
