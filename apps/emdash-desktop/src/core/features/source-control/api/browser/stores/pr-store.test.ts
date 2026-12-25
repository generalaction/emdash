import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { createManualClock } from '@emdash/shared/testing';
import { observable } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectHostAccessState } from '@core/features/projects/api/browser/stores/project-context';
import type { GitCheckoutStore } from '../../../browser/stores/git-checkout-store';
import type { GitRepositoryStore } from './git-repository-store';
import { PrStore } from './pr-store';
import { TaskPrAssociationStore } from './task-pr-association-store';

const mocks = vi.hoisted(() => ({
  getPullRequestsRuntimeClient: vi.fn(),
  captureTelemetry: vi.fn(),
}));

vi.mock('@core/services/pull-requests/api/client', () => ({
  getPullRequestsRuntimeClient: mocks.getPullRequestsRuntimeClient,
}));
vi.mock('@core/primitives/telemetry/browser/telemetry-client', () => ({
  captureTelemetry: mocks.captureTelemetry,
}));

const pullRequest = {
  url: 'https://github.com/example/repo/pull/1',
  identifier: '#1',
  repositoryUrl: 'https://github.com/example/repo',
  status: 'open',
  title: 'Retained pull request',
} as PullRequest;

describe('PrStore Host observations', () => {
  beforeEach(() => {
    mocks.getPullRequestsRuntimeClient.mockReset();
    mocks.captureTelemetry.mockReset();
  });

  it('retains observed PRs as stale and distinguishes never-observed data', () => {
    const state = observable.box<ProjectHostAccessState>(
      { kind: 'ready', hostGeneration: 1 },
      { deep: false }
    );
    const repository = {
      observeHost: <T>(
        observation: { kind: 'never-observed' } | { kind: 'observed'; value: T; observedAt: number }
      ) => {
        if (observation.kind === 'never-observed') return { kind: 'unavailable' as const };
        return state.get().kind === 'ready'
          ? { ...observation, kind: 'fresh' as const }
          : { ...observation, kind: 'stale' as const };
      },
    } as GitRepositoryStore;
    const association = new TaskPrAssociationStore(createManualClock(1_786_000_000_000));
    association.setAssociation([pullRequest], { kind: 'unknown' });
    const store = new PrStore(
      'project-1',
      'workspace-1',
      repository,
      {} as GitCheckoutStore,
      association
    );

    expect(store.pullRequestsObservation).toMatchObject({
      kind: 'fresh',
      value: [pullRequest],
      observedAt: 1_786_000_000_000,
    });

    state.set({ kind: 'degraded', situation: 'offline', recovery: 'automatic' });
    expect(store.pullRequestsObservation).toMatchObject({
      kind: 'stale',
      value: [pullRequest],
    });

    expect(store.pullRequests).toEqual([pullRequest]);
    expect(store.pullRequestsObservation.kind).toBe('stale');
    expect(store.associationKnown).toBe(true);
    store.dispose();

    const neverObserved = new PrStore(
      'project-1',
      'workspace-2',
      repository,
      {} as GitCheckoutStore,
      new TaskPrAssociationStore()
    );
    expect(neverObserved.pullRequestsObservation).toEqual({ kind: 'unavailable' });
    expect(neverObserved.associationKnown).toBe(false);
    neverObserved.dispose();
  });

  it('relies on service-owned reconciliation after merge and mark-ready mutations', async () => {
    const mergePullRequest = vi.fn(async () => ({
      success: true as const,
      data: { sha: 'abc', merged: true },
    }));
    const markReadyForReview = vi.fn(async () => ({ success: true as const, data: undefined }));
    const refreshPullRequest = vi.fn();
    mocks.getPullRequestsRuntimeClient.mockResolvedValue({
      mergePullRequest,
      markReadyForReview,
      refreshPullRequest,
    });
    const association = new TaskPrAssociationStore(createManualClock(1_786_000_000_000));
    association.setAssociation([pullRequest], { kind: 'unknown' });
    const store = new PrStore(
      'project-1',
      'workspace-1',
      {} as GitRepositoryStore,
      {} as GitCheckoutStore,
      association
    );

    await expect(store.mergePr(pullRequest.url, { strategy: 'merge' })).resolves.toEqual({
      success: true,
    });
    await store.markReadyForReview(pullRequest.url);

    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect(markReadyForReview).toHaveBeenCalledTimes(1);
    expect(refreshPullRequest).not.toHaveBeenCalled();
    store.dispose();
  });

  it('tracks the shared fields for missing, successful, and failed merges', async () => {
    const association = new TaskPrAssociationStore();
    association.setAssociation([pullRequest], { kind: 'unknown' });
    const store = new PrStore(
      'project-1',
      'workspace-1',
      {} as GitRepositoryStore,
      {} as GitCheckoutStore,
      association
    );

    mocks.getPullRequestsRuntimeClient
      .mockResolvedValueOnce({
        mergePullRequest: vi.fn(async () => ({
          success: true as const,
          data: { sha: 'abc', merged: true },
        })),
      })
      .mockResolvedValueOnce({
        mergePullRequest: vi.fn(async () => ({
          success: false as const,
          error: { type: 'list_failed' as const, message: 'merge failed' },
        })),
      });

    await store.mergePr(pullRequest.url, { strategy: 'merge' });
    await store.mergePr(pullRequest.url, { strategy: 'merge', bypassRequirements: true });
    await store.mergePr('missing', { strategy: 'squash' });

    expect(mocks.captureTelemetry.mock.calls).toEqual([
      [
        'pr_merged',
        {
          strategy: 'merge',
          bypass_requirements: false,
          success: true,
          project_id: 'project-1',
          task_id: 'workspace-1',
        },
      ],
      [
        'pr_merged',
        {
          strategy: 'merge',
          bypass_requirements: true,
          success: false,
          error_type: 'merge_failed',
          project_id: 'project-1',
          task_id: 'workspace-1',
        },
      ],
      [
        'pr_merged',
        {
          strategy: 'squash',
          bypass_requirements: false,
          success: false,
          error_type: 'pr_not_found',
          project_id: 'project-1',
          task_id: 'workspace-1',
        },
      ],
    ]);
    store.dispose();
  });
});
