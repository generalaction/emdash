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
  const refs = observable({ branches: [] as { oid: string }[] });
  const gitRepository = {
    baseRemote: { name: 'target' },
    get branches() {
      return refs.branches;
    },
    fetchRemote: vi.fn().mockResolvedValue({ success: true, data: undefined }),
    deletePrRef: vi.fn().mockResolvedValue({ success: true, data: undefined }),
  };
  const checkout = observable({ headOid: 'checkout-head', branchName: 'task' });
  const store = new PrStore(
    'project',
    'workspace',
    gitRepository as unknown as GitRepositoryStore,
    checkout as unknown as GitCheckoutStore,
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
    refs,
    checkout,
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
        refspec: '+refs/merge-requests/42/head:refs/emdash/pr/42/head',
        noTags: true,
      });
      expect(getChangedFiles).toHaveBeenCalledTimes(2);
      expect(resource.data?.files).toEqual(files);
    }
  );

  it('opens file diffs at the merge base the file list was diffed from, not the base tip', async () => {
    const h = harness();
    const pr = { ...h.pr, baseRefOid: 'base-tip', headRefOid: 'head', changedFiles: 1 };
    const files = [{ path: 'f.txt', status: 'modified' }];
    const getChangedFiles = vi
      .fn()
      .mockResolvedValue({ success: true, data: { files, mergeBase: 'fork-point' } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    await h.store.getFiles(pr).load();
    expect(getChangedFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        target: {
          kind: 'merge-base',
          base: { kind: 'commit', sha: 'base-tip' },
          head: { kind: 'commit', sha: 'head' },
        },
      })
    );
    expect(h.store.getFileDiffBaseOid(pr)).toBe('fork-point');
  });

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
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(2);
    expect(h.gitRepository.fetchRemote).toHaveBeenNthCalledWith(1);
    expect(h.gitRepository.fetchRemote).toHaveBeenNthCalledWith(2, undefined, {
      refspec: '+refs/pull/42/head:refs/emdash/pr/42/head',
      noTags: true,
    });
    expect(getChangedFiles).toHaveBeenCalledTimes(3);
    expect(resource.data?.files).toEqual([]);
  });

  it('deletes the hidden ref when a fetch completes after the PR turned merged, and catches rejections', async () => {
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
    let resolveRefFetch!: (value: { success: true; data: undefined }) => void;
    h.gitRepository.fetchRemote
      .mockResolvedValueOnce({ success: true, data: undefined })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefFetch = resolve;
          })
      );
    h.gitRepository.deletePrRef.mockRejectedValueOnce(new Error('host offline'));
    const getChangedFiles = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: { type: 'missing-commit' } })
      .mockResolvedValueOnce({
        success: true,
        data: { files: [{ path: 'a.ts', status: 'modified', additions: 1, deletions: 0 }] },
      });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });

    const loadPromise = h.store.getFiles(pr).load();
    await vi.waitFor(() => expect(resolveRefFetch).toBeDefined());
    h.association.updateAssociatedPr({ ...pr, status: 'merged' } as PullRequest);
    resolveRefFetch({ success: true, data: undefined });

    await loadPromise;
    await vi.waitFor(() => expect(h.gitRepository.deletePrRef).toHaveBeenCalledWith(42));
  });

  it('forgets fallback state when a PR closes and reopens so it refetches missing commits', async () => {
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
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(2);

    h.association.updateAssociatedPr({ ...pr, status: 'closed' } as PullRequest);
    h.association.updateAssociatedPr({ ...pr, status: 'open' } as PullRequest);

    await resource.load();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(4);
  });

  it('does not delete hidden refs when PrStore is disposed', async () => {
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
    await h.store.getFiles(pr).load();
    h.store.dispose();
    await Promise.resolve();
    expect(h.gitRepository.deletePrRef).not.toHaveBeenCalled();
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
    { refspec: '+refs/pull/42/head:refs/emdash/pr/42/head', noTags: true },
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

  it.each([
    ['the remote fetch', false],
    ['the PR-ref fetch', true],
  ])(
    'keeps the error and Retry after %s rejects until a retry loads',
    async (_, rejectRefFetch) => {
      const h = harness();
      const disconnected = new Error('Wire transport disconnected');
      h.gitRepository.fetchRemote.mockImplementation(async (_account, options) => {
        if (Boolean(options?.refspec) === rejectRefFetch) throw disconnected;
        return { success: true, data: undefined };
      });
      const files = [{ path: 'review.txt', status: 'modified' }];
      const getChangedFiles = vi
        .fn()
        .mockResolvedValue({ success: false, error: { type: 'missing-commit' } });
      mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
      const pr = missingHeadPr(h);
      const resource = h.store.getFiles(pr);
      await resource.load();
      expect(resource.error).toBe('Wire transport disconnected');
      const fetches = h.gitRepository.fetchRemote.mock.calls.length;

      // The next poll or ref change reloads without fetching again.
      await resource.load();
      expect(resource.error).toBe('Wire transport disconnected');
      expect(resource.data).toBeNull();
      expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(fetches);

      h.gitRepository.fetchRemote.mockResolvedValue({ success: true, data: undefined });
      getChangedFiles.mockResolvedValue({ success: true, data: { files } });
      h.store.retryFiles(pr);
      await vi.waitFor(() => expect(resource.data?.files).toEqual(files));
      expect(resource.error).toBeUndefined();
    }
  );

  it.each([
    ['an empty error', new Error(''), 'github', 'pull request'],
    ['an empty string', '', 'github', 'pull request'],
    ['an empty error for a GitLab merge request', new Error(''), 'gitlab', 'merge request'],
  ])(
    'keeps an error and Retry when a fetch rejects with %s',
    async (_, rejection, provider, kind) => {
      const h = harness();
      h.gitRepository.fetchRemote.mockRejectedValue(rejection);
      mocks.sourceClient.mockResolvedValue({
        checkout: {
          getChangedFiles: vi
            .fn()
            .mockResolvedValue({ success: false, error: { type: 'missing-commit' } }),
        },
      });
      const resource = h.store.getFiles({ ...missingHeadPr(h), provider } as PullRequest);
      await resource.load();
      expect(resource.error).toBe(`Could not fetch the ${kind} files.`);
      await resource.load();
      expect(resource.error).toBe(`Could not fetch the ${kind} files.`);
    }
  );

  it('keeps the error and Retry after re-reading the range rejects', async () => {
    const h = harness();
    const getChangedFiles = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: { type: 'missing-commit' } })
      .mockRejectedValueOnce(new Error('Wire transport disconnected'))
      .mockResolvedValue({ success: false, error: { type: 'missing-commit' } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const resource = h.store.getFiles(missingHeadPr(h));
    await resource.load();
    expect(resource.error).toBe('Wire transport disconnected');
    await resource.load();
    expect(resource.error).toBe('Wire transport disconnected');
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(2);
  });

  it('forgets a failed fetch once the files load, and fetches again when commits go missing later', async () => {
    const h = harness();
    h.gitRepository.fetchRemote.mockRejectedValueOnce(new Error('Wire transport disconnected'));
    const files = [{ path: 'review.txt', status: 'modified' }];
    const getChangedFiles = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: { type: 'missing-commit' } })
      // The commits arrive another way, then go missing again.
      .mockResolvedValueOnce({ success: true, data: { files } })
      .mockResolvedValue({ success: false, error: { type: 'missing-commit' } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const resource = h.store.getFiles(missingHeadPr(h));
    await resource.load();
    expect(resource.error).toBe('Wire transport disconnected');
    await resource.load();
    expect(resource.data?.files).toEqual(files);
    expect(resource.error).toBeUndefined();

    await resource.load();
    expect(resource.error).toBeUndefined();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(3);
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
    await vi.waitFor(() => expect(resource.data?.files).toEqual(files));
    expect(resource.error).toBeUndefined();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(4);
    expect(h.gitRepository.fetchRemote).toHaveBeenNthCalledWith(4, ...prRefFetch);
  });

  const missing = { success: false, error: { type: 'missing-commit' } };
  const unreachable = {
    success: false,
    error: { type: 'network_error', message: 'Could not resolve host' },
  };

  function prRefFetches(h: ReturnType<typeof harness>) {
    return h.gitRepository.fetchRemote.mock.calls.filter((call) => call[1]?.refspec);
  }

  it('keeps one fetch per PR head while two callers alternate different commit ids', async () => {
    const h = harness();
    h.gitRepository.fetchRemote.mockImplementation(async (_account, options) =>
      options?.refspec ? unreachable : { success: true, data: undefined }
    );
    mocks.sourceClient.mockResolvedValue({
      checkout: { getChangedFiles: vi.fn().mockResolvedValue(missing) },
    });
    // The Files tab reads the details PR; the diff stores read the association's
    // copy, which lags a push (and lacks GitLab's base sha until details load).
    const detailsPr = missingHeadPr(h);
    const associationPr = { ...detailsPr, baseRefOid: 'old-base', headRefOid: 'old-head' };
    for (let round = 0; round < 3; round++) {
      await h.store.getFiles(detailsPr).load();
      await h.store.getFiles(associationPr).load();
    }
    expect(prRefFetches(h)).toHaveLength(2);
    expect(h.store.getFiles(detailsPr).error).toMatch(/^Could not fetch the pull request: /);
    expect(h.store.getFiles(associationPr).error).toMatch(/^Could not fetch the pull request: /);
  });

  it('makes a fresh attempt when the PR head changes', async () => {
    const h = harness();
    const files = [{ path: 'review.txt', status: 'modified' }];
    const getChangedFiles = vi
      .fn()
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(missing)
      .mockResolvedValue({ success: true, data: { files } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const pr = missingHeadPr(h);
    await h.store.getFiles(pr).load();
    expect(prRefFetches(h)).toHaveLength(1);

    const pushed = h.store.getFiles({ ...pr, headRefOid: 'head-2' });
    await pushed.load();
    expect(prRefFetches(h)).toHaveLength(2);
    expect(pushed.data?.files).toEqual(files);
  });

  it('fetches a GitHub fork PR head from the base remote', async () => {
    const h = harness();
    const files = [{ path: 'review.txt', status: 'modified' }];
    const getChangedFiles = vi
      .fn()
      .mockResolvedValueOnce(missing)
      .mockResolvedValue({ success: true, data: { files } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const resource = h.store.getFiles({
      ...missingHeadPr(h),
      headRepositoryUrl: 'https://github.com/fork/repo',
    });
    await resource.load();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledTimes(2);
    expect(h.gitRepository.fetchRemote).toHaveBeenNthCalledWith(2, ...prRefFetch);
    expect(resource.data?.files).toEqual(files);
  });

  it('does not fetch the PR ref when fetching the base remote fails', async () => {
    const h = harness();
    h.gitRepository.fetchRemote.mockResolvedValue(unreachable);
    mocks.sourceClient.mockResolvedValue({
      checkout: { getChangedFiles: vi.fn().mockResolvedValue(missing) },
    });
    const resource = h.store.getFiles(missingHeadPr(h));
    await resource.load();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledOnce();
    expect(resource.error).toMatch(/^Could not fetch the pull request: /);
  });

  it('does not build a PR ref from a non-positive PR number', async () => {
    const h = harness();
    mocks.sourceClient.mockResolvedValue({
      checkout: { getChangedFiles: vi.fn().mockResolvedValue(missing) },
    });
    const resource = h.store.getFiles({ ...missingHeadPr(h), identifier: '#-1' });
    await resource.load();
    expect(h.gitRepository.fetchRemote).toHaveBeenCalledOnce();
    expect(prRefFetches(h)).toHaveLength(0);
  });

  it('reloads on a ref change but not on a refresh that changes nothing', async () => {
    const h = harness();
    const files = [{ path: 'review.txt', status: 'modified' }];
    const getChangedFiles = vi.fn().mockResolvedValue({ success: true, data: { files } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    vi.useFakeTimers();
    try {
      const resource = h.store.getFiles(missingHeadPr(h));
      await resource.load();
      const loads = getChangedFiles.mock.calls.length;

      runInAction(() => {
        h.refs.branches = [{ oid: 'a' }];
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getChangedFiles).toHaveBeenCalledTimes(loads + 1);

      runInAction(() => {
        h.refs.branches = [{ oid: 'a' }];
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(getChangedFiles).toHaveBeenCalledTimes(loads + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a retry while the previous retry is still loading', async () => {
    const h = harness();
    let settleRetry: (result: typeof unreachable) => void = () => {};
    h.gitRepository.fetchRemote.mockImplementation(async (_account, options) => {
      if (!options?.refspec) return { success: true, data: undefined };
      if (prRefFetches(h).length === 2) {
        return new Promise((resolve) => {
          settleRetry = resolve;
        });
      }
      return unreachable;
    });
    mocks.sourceClient.mockResolvedValue({
      checkout: { getChangedFiles: vi.fn().mockResolvedValue(missing) },
    });
    const pr = missingHeadPr(h);
    const resource = h.store.getFiles(pr);
    await resource.load();
    expect(prRefFetches(h)).toHaveLength(1);

    h.store.retryFiles(pr);
    await vi.waitFor(() => expect(prRefFetches(h)).toHaveLength(2));
    // A second click lands while the first retry's network fetch is still running.
    h.store.retryFiles(pr);
    settleRetry(unreachable);
    await vi.waitFor(() => expect(resource.loading).toBe(false));
    await resource.load();
    expect(prRefFetches(h)).toHaveLength(2);
    expect(resource.error).toMatch(/^Could not fetch the pull request: /);
  });

  function otherPr(h: ReturnType<typeof harness>, number: number): PullRequest {
    return {
      ...missingHeadPr(h),
      identifier: `#${number}`,
      url: `https://github.com/example/repo/pull/${number}`,
    } as PullRequest;
  }

  async function refEvent(h: ReturnType<typeof harness>, oid: string) {
    runInAction(() => {
      h.refs.branches = [{ oid }];
    });
    await vi.advanceTimersByTimeAsync(1_000);
  }

  it('disposes file lists for a PR the task no longer shows', async () => {
    const h = harness();
    const files = [{ path: 'review.txt', status: 'modified' }];
    const getChangedFiles = vi.fn().mockResolvedValue({ success: true, data: { files } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    vi.useFakeTimers();
    try {
      const first = missingHeadPr(h);
      await h.store.getFiles(first).load();

      const second = otherPr(h, 43);
      h.association.setAssociation([second], { kind: 'unknown' });
      await h.store.getFiles(second).load();
      const loads = getChangedFiles.mock.calls.length;

      await refEvent(h, 'moved');
      expect(getChangedFiles).toHaveBeenCalledTimes(loads + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the same file list when the PR list refreshes with the same PRs', async () => {
    const h = harness();
    const files = [{ path: 'review.txt', status: 'modified' }];
    const getChangedFiles = vi.fn().mockResolvedValue({ success: true, data: { files } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const pr = missingHeadPr(h);
    const resource = h.store.getFiles(pr);
    await resource.load();
    const loads = getChangedFiles.mock.calls.length;

    h.association.setAssociation([{ ...h.pr }], { kind: 'unknown' });
    expect(h.store.getFiles(pr)).toBe(resource);
    expect(resource.data?.files).toEqual(files);
    expect(getChangedFiles).toHaveBeenCalledTimes(loads);
  });

  it('caps the file lists kept across PRs', async () => {
    const h = harness();
    const files = [{ path: 'review.txt', status: 'modified' }];
    const getChangedFiles = vi.fn().mockResolvedValue({ success: true, data: { files } });
    mocks.sourceClient.mockResolvedValue({ checkout: { getChangedFiles } });
    const prs = Array.from({ length: 12 }, (_, index) => otherPr(h, 100 + index));
    h.association.setAssociation(prs, { kind: 'unknown' });
    vi.useFakeTimers();
    try {
      for (const pr of prs) await h.store.getFiles(pr).load();
      const loads = getChangedFiles.mock.calls.length;

      await refEvent(h, 'moved');
      expect(getChangedFiles).toHaveBeenCalledTimes(loads + 8);
    } finally {
      vi.useRealTimers();
    }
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
    expect(resource.data?.files).toEqual(files);
    expect(h.gitRepository.fetchRemote).not.toHaveBeenCalled();
  });
});
