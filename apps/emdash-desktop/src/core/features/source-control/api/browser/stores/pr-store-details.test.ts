import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { createController } from '@emdash/wire/rpc';
import { cell, expose, snapshot } from '@emdash/wire/state';
import { defineWireComponent } from '@emdash/wire/worker';
import { observable, reaction, runInAction } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { pullRequestsContract } from '@core/services/pull-requests/api/contract';
import type { PullRequestDetails } from '@core/services/pull-requests/api/schemas';
import type { GitCheckoutStore } from '../../../browser/stores/git-checkout-store';
import type { GitRepositoryStore } from './git-repository-store';
import { PrStore } from './pr-store';
import { TaskPrAssociationStore } from './task-pr-association-store';

const mocks = vi.hoisted(() => ({ client: vi.fn(), sourceClient: vi.fn() }));
vi.mock('@core/features/source-control/api/browser/client', () => ({
  getSourceControlClient: mocks.sourceClient,
  checkoutSelector: (workspaceId: string) => ({ workspaceId }),
}));
vi.mock('@core/services/pull-requests/api/client', () => ({
  getPullRequestsRuntimeClient: mocks.client,
}));
const scopes: Scope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) await scope.dispose();
  vi.resetAllMocks();
});

function harness() {
  const scope = createScope();
  scopes.push(scope);
  const pr = {
    repositoryUrl: 'https://github.com/example/repo',
    identifier: '#42',
    url: 'https://github.com/example/repo/pull/42',
    status: 'open',
    title: 'Original',
  } as PullRequest;
  const state = cell<PullRequestDetails>({
    pr,
    comments: [],
    commentsFetchedAt: null,
    refreshing: false,
    stale: false,
    errors: {},
  });
  const acquired = vi.fn();
  const released = vi.fn();
  const definition = defineWireComponent({
    id: 'pr-store-details-test',
    contract: pullRequestsContract,
    configSchema: z.object({}),
    requirements: {},
    create: ({ instance, scope: owner }) => {
      const details = expose(
        pullRequestsContract.details,
        {
          state: (key, lease) => {
            acquired(key);
            lease.add(() => released(key));
            return state;
          },
        },
        { lingerMs: 0 }
      );
      const syncState = expose(pullRequestsContract.syncState, {
        state: () => cell({ phase: 'idle' as const, kind: null }),
      });
      owner.add(() => details.dispose());
      owner.add(() => syncState.dispose());
      return instance({
        scope: owner,
        controller: createController(pullRequestsContract, { details, syncState }),
      });
    },
  });
  const component = definition.create({ scope, config: {}, dependencies: {} });
  mocks.client.mockResolvedValue(component.client);
  const association = new TaskPrAssociationStore();
  association.setAssociation([pr], { kind: 'unknown' });
  const gitRepository = {
    baseRemote: { name: 'target' },
    branches: [],
    fetchRemote: vi.fn().mockResolvedValue({ success: true, data: undefined }),
    fetchPrForReview: vi.fn(),
  };
  const store = new PrStore(
    'project',
    'workspace',
    gitRepository as unknown as GitRepositoryStore,
    {} as GitCheckoutStore,
    association
  );
  scope.add(() => store.dispose());
  const demand = observable({ visible: false, comments: false });
  return {
    scope,
    store,
    component,
    pr,
    association,
    gitRepository,
    state,
    acquired,
    released,
    demand,
    bind: () => store.bindDetails(() => demand),
  };
}

describe('PrStore scoped detail interest', () => {
  it('observes pushed snapshots through MobX and releases when hidden or disposed', async () => {
    const h = harness();
    h.bind();
    expect(mocks.client).not.toHaveBeenCalled();
    runInAction(() => {
      h.demand.visible = true;
    });
    await vi.waitFor(() => expect(h.acquired).toHaveBeenCalledTimes(1));
    const seen = vi.fn();
    h.scope.add(reaction(() => h.store.details?.pr?.title, seen));
    h.state.set({ ...snapshot(h.state).value, pr: { ...h.pr, title: 'External update' } });
    await vi.waitFor(() => expect(h.store.details?.pr?.title).toBe('External update'));
    expect(seen).toHaveBeenCalled();
    runInAction(() => {
      h.demand.visible = false;
    });
    await vi.waitFor(() => expect(h.released).toHaveBeenCalledTimes(1));
    expect(h.store.details).toBeNull();
    runInAction(() => {
      h.demand.visible = true;
    });
    await vi.waitFor(() => expect(h.acquired).toHaveBeenCalledTimes(2));
    h.store.dispose();
    await vi.waitFor(() => expect(h.released).toHaveBeenCalledTimes(2));
    runInAction(() => {
      h.demand.comments = true;
    });
    expect(h.acquired).toHaveBeenCalledTimes(2);
  });

  it('changes comment demand and PR identity without resubscribing on metadata updates', async () => {
    const h = harness();
    runInAction(() => {
      h.demand.visible = true;
    });
    h.bind();
    await vi.waitFor(() => expect(h.acquired).toHaveBeenCalledTimes(1));
    h.association.updateAssociatedPr({ ...h.pr, title: 'Updated', headRefOid: 'next-head' });
    expect(h.acquired).toHaveBeenCalledTimes(1);
    runInAction(() => {
      h.demand.comments = true;
    });
    await vi.waitFor(() => expect(h.acquired).toHaveBeenCalledTimes(2));
    expect(h.acquired).toHaveBeenLastCalledWith({
      repositoryUrl: h.pr.repositoryUrl,
      number: 42,
      comments: true,
    });
    h.association.setAssociation(
      [{ ...h.pr, url: `${h.pr.repositoryUrl}/pull/43`, identifier: '#43' }],
      { kind: 'unknown' }
    );
    await vi.waitFor(() => expect(h.acquired).toHaveBeenCalledTimes(3));
    expect(h.acquired).toHaveBeenLastCalledWith({
      repositoryUrl: h.pr.repositoryUrl,
      number: 43,
      comments: true,
    });
    h.association.setAssociation([], { kind: 'unknown' });
    await vi.waitFor(() => expect(h.released).toHaveBeenCalledTimes(3));
    expect(h.store.details).toBeNull();
  });

  it('does not attach a late client after visibility has ended', async () => {
    const h = harness();
    let resolve!: (client: typeof h.component.client) => void;
    mocks.client.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      })
    );
    runInAction(() => {
      h.demand.visible = true;
    });
    h.bind();
    runInAction(() => {
      h.demand.visible = false;
    });
    resolve(h.component.client);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.acquired).not.toHaveBeenCalled();
    expect(h.store.details).toBeNull();
  });

  it('reports client failure and retries when interest is reacquired', async () => {
    const h = harness();
    mocks.client.mockRejectedValueOnce(new Error('Worker unavailable'));
    runInAction(() => {
      h.demand.visible = true;
    });
    h.bind();
    await vi.waitFor(() =>
      expect(h.store.details?.errors.metadata).toMatchObject({
        message: 'Error: Worker unavailable',
      })
    );
    expect(h.store.details?.stale).toBe(true);
    runInAction(() => {
      h.demand.visible = false;
    });
    runInAction(() => {
      h.demand.visible = true;
    });
    await vi.waitFor(() => expect(h.acquired).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.store.details?.stale).toBe(false));
  });
});

describe('PrStore mark-ready errors', () => {
  it('surfaces provider scope errors instead of reporting success', async () => {
    const h = harness();
    const hint = 'Reconnect GitLab with an api-scoped token.';
    mocks.client.mockResolvedValue({
      markReadyForReview: vi.fn(async () => ({
        success: false,
        error: { type: 'auth_required', integrationId: 'gitlab', host: 'gitlab.com', hint },
      })),
    });
    await expect(h.store.markReadyForReview(h.pr.url)).rejects.toThrow(hint);
  });
  it('completes a successful mark-ready operation', async () => {
    const h = harness();
    const markReady = vi.fn(async () => ({ success: true }));
    mocks.client.mockResolvedValue({ markReadyForReview: markReady });
    await expect(h.store.markReadyForReview(h.pr.url)).resolves.toBeUndefined();
    expect(markReady).toHaveBeenCalledWith({ repositoryUrl: h.pr.repositoryUrl, number: 42 });
  });
});

describe('PrStore missing review commits', () => {
  it.each([false, true])(
    'recovers GitLab file diffs through the target MR ref (fork: %s)',
    async (isFork) => {
      const h = harness();
      const repositoryUrl = 'https://gitlab.com/group/nested/repo';
      const mr = {
        ...h.pr,
        provider: 'gitlab',
        identifier: '!42',
        repositoryUrl,
        url: `${repositoryUrl}/-/merge_requests/42`,
        headRepositoryUrl: isFork ? 'https://gitlab.com/fork/repo' : repositoryUrl,
        baseRefOid: 'base',
        headRefOid: 'head',
        headRefName: 'feature/review',
        changedFiles: 1,
      } as PullRequest;
      const files = [{ path: 'review.txt', status: 'modified' }];
      const getChangedFiles = vi
        .fn()
        .mockResolvedValueOnce({ success: false, error: { type: 'missing-commit' } })
        .mockResolvedValueOnce({ success: true, data: { files } });
      mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
      const resource = h.store.getFiles(mr);
      await resource.load();
      expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(2);
      expect(h.gitRepository.fetchRemote).toHaveBeenNthCalledWith(2, undefined, {
        refspec: 'refs/merge-requests/42/head:refs/emdash/pr/42/head',
        force: true,
      });
      expect(h.gitRepository.fetchPrForReview).not.toHaveBeenCalled();
      expect(getChangedFiles).toHaveBeenCalledTimes(2);
      expect(resource.data).toEqual(files);
    }
  );

  it('fetches the PR head into a hidden ref at most once per PR head', async () => {
    const h = harness();
    const pr = {
      ...h.pr,
      provider: 'github',
      headRepositoryUrl: h.pr.repositoryUrl,
      baseRefOid: 'base',
      headRefOid: 'head',
      headRefName: 'master',
      changedFiles: 1,
    } as PullRequest;
    const getChangedFiles = vi
      .fn()
      .mockResolvedValue({ success: false, error: { type: 'missing-commit' } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const resource = h.store.getFiles(pr);
    await resource.load();
    await resource.load();
    expect(h.gitRepository.fetchPrForReview).not.toHaveBeenCalled();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(2);
    expect(h.gitRepository.fetchRemote).toHaveBeenNthCalledWith(1);
    expect(h.gitRepository.fetchRemote).toHaveBeenNthCalledWith(2, undefined, {
      refspec: 'refs/pull/42/head:refs/emdash/pr/42/head',
      force: true,
    });
    expect(getChangedFiles).toHaveBeenCalledTimes(3);
    expect(resource.data).toEqual([]);
  });

  function missingHeadPr(h: ReturnType<typeof harness>): PullRequest {
    return {
      ...h.pr,
      provider: 'github',
      headRepositoryUrl: h.pr.repositoryUrl,
      baseRefOid: 'base',
      headRefOid: 'head',
      headRefName: 'master',
      changedFiles: 1,
    } as PullRequest;
  }

  const prRefFetch = [
    undefined,
    { refspec: 'refs/pull/42/head:refs/emdash/pr/42/head', force: true },
  ] as const;

  it('surfaces a failed PR-ref fetch and keeps it without fetching again on reload', async () => {
    const h = harness();
    h.gitRepository.fetchRemote.mockImplementation(async (_account, options) =>
      options?.refspec
        ? { success: false, error: { type: 'network_error', message: 'Could not resolve host' } }
        : { success: true, data: undefined }
    );
    const getChangedFiles = vi
      .fn()
      .mockResolvedValue({ success: false, error: { type: 'missing-commit' } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const resource = h.store.getFiles(missingHeadPr(h));
    await resource.load();
    expect(resource.error).toMatch(/^Could not fetch the pull request: /);
    const message = resource.error;
    await resource.load();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(2);
    expect(resource.error).toBe(message);
    expect(resource.data).toBeNull();
  });

  it('fetches the PR ref again when the user retries after a failed fetch', async () => {
    const h = harness();
    h.gitRepository.fetchRemote
      .mockResolvedValueOnce({ success: true, data: undefined })
      .mockResolvedValueOnce({
        success: false,
        error: { type: 'network_error', message: 'Could not resolve host' },
      })
      .mockResolvedValue({ success: true, data: undefined });
    const files = [{ path: 'review.txt', status: 'modified' }];
    const getChangedFiles = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: { type: 'missing-commit' } })
      .mockResolvedValueOnce({ success: false, error: { type: 'missing-commit' } })
      .mockResolvedValueOnce({ success: false, error: { type: 'missing-commit' } })
      .mockResolvedValue({ success: true, data: { files } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const pr = missingHeadPr(h);
    const resource = h.store.getFiles(pr);
    await resource.load();
    expect(resource.error).toBeDefined();

    h.store.retryFiles(pr);
    await vi.waitFor(() => expect(resource.data).toEqual(files));
    expect(resource.error).toBeUndefined();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(4);
    expect(h.gitRepository.fetchRemote).toHaveBeenNthCalledWith(4, ...prRefFetch);
  });

  it('does not fetch a request ref when the diff is already available', async () => {
    const h = harness();
    const files = [{ path: 'review.txt', status: 'modified' }];
    mocks.sourceClient.mockResolvedValue({
      checkout: { getChangedFiles: vi.fn().mockResolvedValue({ success: true, data: { files } }) },
    });
    const resource = h.store.getFiles({
      ...h.pr,
      baseRefOid: 'base',
      headRefOid: 'head',
      changedFiles: 1,
    });
    await resource.load();
    expect(resource.data).toEqual(files);
    expect(h.gitRepository.fetchPrForReview).not.toHaveBeenCalled();
  });
});
