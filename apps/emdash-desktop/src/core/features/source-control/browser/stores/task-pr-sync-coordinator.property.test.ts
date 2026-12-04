/**
 * Property test: a task is associated only with pull requests from its exact head.
 *
 * Law: for every PR cache of a base repository U (heads in U and in a fork F, branch names
 * shared across heads) and every task whose upstream is branch b on U or on F, re-deriving the
 * task's association through the coordinator's real cache lookups yields exactly the cached
 * PRs on U whose head repository is the upstream's repository and whose head branch is b.
 *
 * Guards:
 * - 9b6129dd13 / 852e443508 fix(source-control): match pull requests by exact head
 *   (#3018, #3023): the coordinator looked PRs up by branch name only.
 * - e429eff900 fix: filter fork PR lookup by owner to avoid same-branch-name collisions (#1644).
 * - c1d015c8a1 fix: wrong prs associated with tasks (#1764): the task's source branch was matched
 *   together with its own branch, so the source branch's pull request was shown as the task's.
 * - 48dcc16f86 fix(source-control): prefer live checkout state for PR drift (#3030): the drift shown for the
 *   task's PR is derived from the live checkout facts whenever the checkout model has them.
 */
import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { ok } from '@emdash/shared';
import fc from 'fast-check';
import { observable, runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { GitRepositoryStore } from '@core/features/source-control/api/browser/stores/git-repository-store';
import { getTaskPrAssociationStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import type { TaskManagerStore } from '@core/features/tasks/api/browser/stores/task-manager';
import { createUnprovisionedTask } from '@core/features/tasks/api/browser/stores/task-store';
import type { Task, WorkspaceObservedPrFacts } from '@core/primitives/tasks/api';
import { TaskPrSyncCoordinator } from './task-pr-sync-coordinator';

const cache = vi.hoisted(() => ({ prs: [] as PullRequest[] }));
const live = vi.hoisted(() => ({
  checkout: null as null | {
    branchName: string | null;
    headTrackingSnapshot: { headOid: string | null; ahead: number | null; behind: number | null };
  },
}));

vi.mock('@core/features/workspaces/api/browser/stores/workspace-registry', () => ({
  workspaceRegistry: { get: () => (live.checkout ? { get: () => live.checkout } : undefined) },
}));

vi.mock('@core/manifests/browser/task-persistent-stores', async () => {
  const { sourceControlPersistentTaskStoreContributions } =
    await import('@core/features/source-control/contributions/browser/task-stores');
  return {
    taskPersistentStoreContributions: sourceControlPersistentTaskStoreContributions.filter(
      (contribution) => contribution.token.id === 'source-control.task-pr-association'
    ),
  };
});
vi.mock('@core/manifests/browser/task-scoped-stores', () => ({ taskStoreContributions: [] }));
vi.mock('@core/services/pull-requests/api/client', () => ({
  // A faithful in-memory PR cache: each lookup answers exactly what its name promises.
  getPullRequestsRuntimeClient: async () => ({
    getPullRequestByUrl: async ({ url }: { url: string }) =>
      ok({ pr: cache.prs.find((pr) => pr.url === url) ?? null }),
    getPullRequestsForHead: async (input: {
      repositoryUrl: string;
      headRepositoryUrl: string;
      headRefName: string;
    }) =>
      ok({
        prs: cache.prs.filter(
          (pr) =>
            pr.repositoryUrl === input.repositoryUrl &&
            pr.headRepositoryUrl === input.headRepositoryUrl &&
            pr.headRefName === input.headRefName
        ),
      }),
    getPullRequestsForBranch: async (input: { repositoryUrl: string; branch: string }) =>
      ok({
        prs: cache.prs.filter(
          (pr) =>
            pr.headRefName === input.branch &&
            (pr.repositoryUrl === input.repositoryUrl ||
              pr.headRepositoryUrl === input.repositoryUrl)
        ),
      }),
    syncState: undefined,
  }),
}));

const U = 'https://github.com/upstream/repo';
const F = 'https://github.com/fork/repo';
const BRANCHES = ['main', 'feature', 'feature/x'];

function pr(n: number, head: string, ref: string, headRefOid = 'h0'): PullRequest {
  return {
    url: `${U}/pull/${n}`,
    headRefOid,
    repositoryUrl: U,
    headRepositoryUrl: head,
    headRefName: ref,
    status: 'open',
    title: `PR ${n}`,
  } as unknown as PullRequest;
}

function task(): Task {
  return {
    id: 'task-1',
    projectId: 'project-1',
    name: 'Task',
    status: 'todo',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    statusChangedAt: '2026-01-01T00:00:00.000Z',
    isPinned: false,
    prs: [],
    conversations: {},
    workspaceId: 'workspace-1',
    type: 'task',
  } as Task;
}

describe('TaskPrSyncCoordinator association', () => {
  it('associates only PRs from the exact upstream head', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc.record({
            n: fc.integer({ min: 1, max: 30 }),
            fork: fc.boolean(),
            ref: fc.constantFrom(...BRANCHES),
          }),
          { maxLength: 8, selector: (p) => p.n }
        ),
        fc.boolean(),
        fc.constantFrom(...BRANCHES),
        async (cached, upstreamIsFork, branch) => {
          cache.prs = cached.map((p) => pr(p.n, p.fork ? F : U, p.ref));
          live.checkout = null;
          const store = createUnprovisionedTask(task());
          const tasks = {
            tasks: observable.map([['task-1', store]]),
          } as unknown as TaskManagerStore;
          const repository = observable({
            pullRequestRepositoryUrl: U,
            canonicalPushRepositoryUrl: upstreamIsFork ? F : U,
            providerRepositoryObservation: { kind: 'unavailable' },
          }) as unknown as GitRepositoryStore;
          runInAction(() => {
            store.workspaceObservedPr = {
              branch,
              prBreadcrumb: null,
              upstream: { mergeRef: `refs/heads/${branch}`, remoteUrl: upstreamIsFork ? F : U },
              headOid: null,
              ahead: null,
              behind: null,
            } as WorkspaceObservedPrFacts;
          });
          const coordinator = new TaskPrSyncCoordinator(tasks, repository);
          try {
            await (coordinator as unknown as { reloadTask(s: unknown): Promise<void> }).reloadTask(
              store
            );
            const associated = getTaskPrAssociationStore(store)
              .pullRequests.map((p) => p.url)
              .sort();
            const expected = cache.prs
              .filter(
                (p) => p.headRepositoryUrl === (upstreamIsFork ? F : U) && p.headRefName === branch
              )
              .map((p) => p.url)
              .sort();
            expect(associated).toEqual(expected);
          } finally {
            coordinator.dispose();
          }
        }
      )
    );
  });

  it('derives drift from the live checkout facts when the checkout model has them', async () => {
    const facts = fc.record({
      headOid: fc.option(fc.constantFrom('h0', 'h1', 'h2'), { nil: null }),
      ahead: fc.option(fc.nat(2), { nil: null }),
      behind: fc.option(fc.nat(2), { nil: null }),
    });
    await fc.assert(
      fc.asyncProperty(
        facts,
        fc.option(facts, { nil: null }),
        fc.constantFrom('h0', 'h1'),
        async (observedFacts, liveFacts, prHead) => {
          cache.prs = [pr(1, U, 'feature', prHead)];
          live.checkout = liveFacts
            ? { branchName: 'feature', headTrackingSnapshot: liveFacts }
            : null;
          const store = createUnprovisionedTask(task());
          const tasks = {
            tasks: observable.map([['task-1', store]]),
          } as unknown as TaskManagerStore;
          const repository = observable({
            pullRequestRepositoryUrl: U,
            canonicalPushRepositoryUrl: U,
            providerRepositoryObservation: { kind: 'unavailable' },
          }) as unknown as GitRepositoryStore;
          runInAction(() => {
            store.workspaceId = 'workspace-1';
            store.workspaceObservedPr = {
              branch: 'feature',
              prBreadcrumb: null,
              upstream: { mergeRef: 'refs/heads/feature', remoteUrl: U },
              ...observedFacts,
            } as WorkspaceObservedPrFacts;
          });
          const coordinator = new TaskPrSyncCoordinator(tasks, repository);
          try {
            await (coordinator as unknown as { reloadTask(s: unknown): Promise<void> }).reloadTask(
              store
            );
            // Expected kind worked out here: live facts win when the checkout model has them.
            const facts = liveFacts ?? observedFacts;
            const expectedKind =
              facts.headOid === null ? 'unknown' : facts.headOid === prHead ? 'in-sync' : 'drifted';
            expect(getTaskPrAssociationStore(store).checkoutDrift.kind).toBe(expectedKind);
          } finally {
            coordinator.dispose();
            live.checkout = null;
          }
        }
      )
    );
  });
});
