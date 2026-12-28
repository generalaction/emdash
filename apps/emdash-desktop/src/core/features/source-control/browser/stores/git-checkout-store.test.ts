import type {
  CheckoutHeadState,
  CheckoutStatusState,
  CheckoutUpstream,
} from '@emdash/core/runtimes/git/api';
import { localBranchRefSchema, remoteBranchRefSchema } from '@emdash/core/runtimes/git/api';
import { err, ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import { cell, expose, flushStateTurn, query, type Cell, type Query } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { autorun } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SourceControlClientModule from '@core/features/source-control/api/browser/client';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import { sourceControlContract } from '../../api';
import { GitCheckoutStore } from './git-checkout-store';

const mocks = vi.hoisted(() => ({
  getChangedFiles: vi.fn(),
  getGitRepositoryStore: vi.fn(),
  pushRun: vi.fn(),
  readFileText: vi.fn(),
  getPullRequestsForHead: vi.fn(),
  refreshPullRequest: vi.fn(),
  refreshRepository: vi.fn(),
}));

let statusState: ReturnType<typeof cell<CheckoutStatusState>>;
let headState: ReturnType<typeof cell<CheckoutHeadState>>;
let wire: ReturnType<typeof createSourceControlWire> | undefined;
let stageStarted: Deferred<void>;
let releaseStage: Deferred<void>;
let failStage: boolean;
let unstageStarted: Deferred<void>;
let releaseUnstage: Deferred<void>;

vi.mock('@core/features/source-control/api/browser/client', async (importOriginal) => {
  const actual = await importOriginal<typeof SourceControlClientModule>();
  return {
    ...actual,
    getSourceControlClient: async () => wire!.client,
  };
});

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => ({
    fs: {
      readText: mocks.readFileText,
    },
  }),
}));

vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: mocks.getGitRepositoryStore,
}));

vi.mock('@core/services/pull-requests/api/client', () => ({
  getPullRequestsRuntimeClient: async () => ({
    getPullRequestsForHead: mocks.getPullRequestsForHead,
    refreshPullRequest: mocks.refreshPullRequest,
    refreshRepository: mocks.refreshRepository,
  }),
}));

const repositoryUrl = 'https://github.com/emdash/emdash';
const forkUrl = 'https://github.com/contributor/emdash';

describe('GitCheckoutStore', () => {
  beforeEach(() => {
    statusState = cell(status());
    headState = cell(head('main'));
    stageStarted = deferred<void>();
    releaseStage = deferred<void>();
    failStage = false;
    unstageStarted = deferred<void>();
    releaseUnstage = deferred<void>();
    mocks.getChangedFiles.mockResolvedValue(ok({ files: [] }));
    mocks.getPullRequestsForHead.mockResolvedValue(ok({ prs: [] }));
    mocks.refreshPullRequest.mockResolvedValue(ok(undefined));
    mocks.refreshRepository.mockResolvedValue(ok(undefined));
    mocks.getGitRepositoryStore.mockReturnValue({
      pushRemote: { name: 'origin', url: 'https://example.com/repo.git' },
    });
    mocks.pushRun.mockImplementation(async () => {
      headState.set(head('main'));
      return ok({ output: '' });
    });
    wire = createSourceControlWire();
  });

  afterEach(async () => {
    await wire?.dispose();
    wire = undefined;
    vi.clearAllMocks();
  });

  it('binds status and head through remote and refreshes changed files on status updates', async () => {
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();

    await waitFor(() => store.branchName === 'main');

    expect(store.hasData).toBe(true);
    expect(store.branchName).toBe('main');
    expect(store.aheadCount).toBe(2);
    expect(store.behindCount).toBe(1);
    expect(store.headTrackingSnapshot).toEqual({
      headOid: '1234567890123456789012345678901234567890',
      ahead: 2,
      behind: 1,
    });
    expect(store.isPublished).toBe(true);
    expect(mocks.getChangedFiles).toHaveBeenCalledTimes(2);

    statusState.set(status('src/index.ts'));
    await waitFor(() => store.fileChanges.some((change) => change.path === 'src/index.ts'));

    expect(mocks.getChangedFiles).toHaveBeenCalledTimes(4);
    store.dispose();
  });

  it('shows untracked files without counts and reads nothing when the host sends no stats', async () => {
    // A workspace server before protocol 12.4 sends untracked entries without stats.
    statusState.set(untrackedStatus(['notes.md', 'data.bin']));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();

    await waitFor(() => store.unstagedFileChanges.length === 2);

    expect(store.unstagedFileChanges.map((change) => change.additions)).toEqual([0, 0]);
    expect(mocks.readFileText).not.toHaveBeenCalled();
    store.dispose();
  });

  it('runs one diff refresh at a time and lets the newest status replace a queued one', async () => {
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');
    expect(mocks.getChangedFiles).toHaveBeenCalledTimes(2);

    const blocked = deferred<void>();
    mocks.getChangedFiles.mockImplementation(async () => {
      await blocked.promise;
      return ok({ files: [] });
    });
    statusState.set(status('src/one.ts'));
    await waitFor(() => mocks.getChangedFiles.mock.calls.length === 4);
    for (const next of ['src/two.ts', 'src/three.ts']) {
      const revision = store.statusRevision;
      statusState.set(status(next));
      await waitFor(() => store.statusRevision > revision);
    }

    // Two newer statuses arrived while a refresh was in flight: nothing restarts it.
    expect(mocks.getChangedFiles).toHaveBeenCalledTimes(4);
    blocked.resolve();
    await waitFor(() => mocks.getChangedFiles.mock.calls.length === 6);
    await waitFor(() => hasPath(store.unstagedFileChanges, 'src/three.ts'));
    // Exactly one queued refresh ran, for the newest status.
    expect(mocks.getChangedFiles).toHaveBeenCalledTimes(6);
    store.dispose();
  });

  it('skips the diff refresh when status is unchanged and has no tracked changes', async () => {
    statusState.set(untrackedStatus(['notes.md']));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.unstagedFileChanges.length === 1);
    expect(mocks.getChangedFiles).toHaveBeenCalledTimes(2);

    for (let index = 0; index < 5; index += 1) {
      const revision = store.statusRevision;
      statusState.set(untrackedStatus(['notes.md']));
      await waitFor(() => store.statusRevision > revision);
    }
    expect(mocks.getChangedFiles).toHaveBeenCalledTimes(2);

    // Untracked files come and go without a refresh: they are projected from status.
    statusState.set(untrackedStatus(['notes.md', 'new.md']));
    await waitFor(() => store.unstagedFileChanges.length === 2);
    expect(mocks.getChangedFiles).toHaveBeenCalledTimes(2);

    // A tracked change keeps refreshing on equal status: its numstat counts can move.
    statusState.set(status('src/index.ts'));
    await waitFor(() => mocks.getChangedFiles.mock.calls.length === 4);
    const revision = store.statusRevision;
    statusState.set(status('src/index.ts'));
    await waitFor(() => store.statusRevision > revision);
    await waitFor(() => mocks.getChangedFiles.mock.calls.length === 6);
    store.dispose();
  });

  it('does not let a refresh hung before retry hold up the new binding', async () => {
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');
    const hung = deferred<void>();
    mocks.getChangedFiles.mockImplementation(async () => {
      await hung.promise;
      return ok({ files: [] });
    });
    statusState.set(status('src/one.ts'));
    await waitFor(() => mocks.getChangedFiles.mock.calls.length === 4);

    mocks.getChangedFiles.mockResolvedValue(ok({ files: [] }));
    await store.retry();
    await waitFor(() => mocks.getChangedFiles.mock.calls.length === 6);

    hung.resolve();
    store.dispose();
  });

  it('reports live status errors after startup', async () => {
    const { store, live } = await startedStore();
    expect(store.error).toBeUndefined();

    live('status').set(status(), { status: 'error', error: new Error('too large to send') });
    await waitFor(() => store.error === 'too large to send');
    expect(store.statusIssue).toBe('Git status unavailable');

    // Loading again proves nothing yet; the next good value does.
    live('status').set(status(), { status: 'loading' });
    flushStateTurn();
    expect(store.error).toBe('too large to send');
    live('status').set(status('src/index.ts'), { status: 'live' });
    await waitFor(() => store.error === undefined);
    expect(store.statusIssue).toBeUndefined();
    store.dispose();
  });

  it('reports live head errors after startup without calling status unavailable', async () => {
    const { store, live } = await startedStore();

    live('head').set(head('main'), { status: 'error', error: new Error('head failed') });
    await waitFor(() => store.error === 'head failed');
    expect(store.statusIssue).toBeUndefined();

    live('head').set(head('main'), { status: 'live' });
    await waitFor(() => store.error === undefined);
    store.dispose();
  });

  it('uses checkout upstream state instead of repository branch inventory', async () => {
    headState.set(head('main', { kind: 'none' }));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');

    expect(store.isPublished).toBe(false);
    expect(store.aheadCount).toBe(0);
    expect(store.behindCount).toBe(0);
    expect(store.headTrackingSnapshot).toEqual({
      headOid: '1234567890123456789012345678901234567890',
      ahead: null,
      behind: null,
    });
    expect(mocks.getGitRepositoryStore).not.toHaveBeenCalled();
    store.dispose();
  });

  it('does not treat a local upstream as a published branch', async () => {
    headState.set(
      head('main', {
        kind: 'local',
        mergeRef: localBranchRefSchema.parse('refs/heads/other'),
        tracking: {
          kind: 'resolved',
          ref: localBranchRefSchema.parse('refs/heads/other'),
          oid: '1234567890123456789012345678901234567890',
          ahead: 3,
          behind: 2,
        },
      })
    );
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');

    expect(store.isPublished).toBe(false);
    expect(store.aheadCount).toBe(3);
    expect(store.behindCount).toBe(2);
    store.dispose();
  });

  describe('upstreamGone', () => {
    const goneUpstream = (
      overrides: Partial<Extract<CheckoutUpstream, { kind: 'remote' }>> = {}
    ): CheckoutUpstream => ({
      kind: 'remote',
      remote: 'origin',
      mergeRef: localBranchRefSchema.parse('refs/heads/feature'),
      tracking: { kind: 'unresolved' },
      ...overrides,
    });
    const resolvedUpstream = (ahead: number): CheckoutUpstream =>
      goneUpstream({
        tracking: {
          kind: 'resolved',
          ref: remoteBranchRefSchema.parse('refs/remotes/origin/feature'),
          oid: '1234567890123456789012345678901234567890',
          ahead,
          behind: 0,
        },
      });

    async function storeWithHead(state: CheckoutHeadState) {
      headState.set(state);
      const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
      store.start();
      await waitFor(() => store.hasData);
      return store;
    }

    it('reports a published branch whose remote branch was deleted and pruned', async () => {
      const store = await storeWithHead(head('feature', goneUpstream()));

      expect(store.isPublished).toBe(true);
      expect(store.aheadCount).toBe(0);
      expect(store.upstreamGone).toBe(true);
      store.dispose();
    });

    it('clears once a push recreates the remote branch', async () => {
      const store = await storeWithHead(head('feature', goneUpstream()));
      mocks.pushRun.mockImplementation(async () => {
        headState.set(head('feature', resolvedUpstream(0)));
        return ok({ output: '' });
      });

      await expect(store.push()).resolves.toMatchObject({ success: true });
      await waitFor(() => !store.upstreamGone);

      expect(mocks.pushRun).toHaveBeenCalledWith(
        expect.objectContaining({ options: { remote: 'origin' } }),
        expect.anything()
      );
      expect(store.isPublished).toBe(true);
      expect(store.aheadCount).toBe(0);
      store.dispose();
    });

    it.each<[string, CheckoutHeadState]>([
      ['a branch level with its upstream', head('feature', resolvedUpstream(0))],
      ['a branch ahead of its upstream', head('feature', resolvedUpstream(2))],
      ['a branch without an upstream', head('feature', { kind: 'none' })],
      [
        'a missing local upstream',
        head('feature', {
          kind: 'local',
          mergeRef: localBranchRefSchema.parse('refs/heads/feature'),
          tracking: { kind: 'unresolved' },
        }),
      ],
      [
        'a missing upstream with another name',
        head(
          'feature',
          goneUpstream({ mergeRef: localBranchRefSchema.parse('refs/heads/renamed') })
        ),
      ],
      [
        'an unborn branch',
        {
          kind: 'unborn',
          ref: localBranchRefSchema.parse('refs/heads/feature'),
          upstream: goneUpstream(),
        },
      ],
      [
        'a detached head',
        {
          kind: 'detached',
          shortHash: '1234567',
          oid: '1234567890123456789012345678901234567890',
        },
      ],
    ])('is false for %s', async (_description, state) => {
      const store = await storeWithHead(state);

      expect(store.upstreamGone).toBe(false);
      store.dispose();
    });

    it.each<[string, unknown]>([
      ['pushes go to another remote', { pushRemote: { name: 'fork', url: `${forkUrl}.git` } }],
      [
        'the pinned push remote was removed',
        {
          pushRemote: null,
          effectiveGitSettings: {
            pushRemote: {
              value: null,
              provenance: { kind: 'broken-setting', staleValue: 'fork' },
            },
          },
        },
      ],
      [
        'the remotes are not loaded',
        {
          pushRemote: null,
          remotesObservation: { kind: 'unavailable' },
          effectiveGitSettings: {
            pushRemote: { value: null, provenance: { kind: 'unresolvable' } },
          },
        },
      ],
      ['the repository store is missing', undefined],
    ])('is false when %s', async (_description, repository) => {
      mocks.getGitRepositoryStore.mockReturnValue(repository);
      const store = await storeWithHead(head('feature', goneUpstream()));

      expect(store.isPublished).toBe(true);
      expect(store.upstreamGone).toBe(false);
      store.dispose();
    });
  });

  it('publishes through the checkout and refreshes head before settling', async () => {
    headState.set(head('main', { kind: 'none' }));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');
    const snapshotSpy = vi.spyOn(headState.__stateNode, 'currentSnapshot');
    snapshotSpy.mockClear();

    await expect(store.publishCurrentBranch()).resolves.toMatchObject({ success: true });
    await waitFor(() => store.isPublished);

    expect(mocks.pushRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'workspace-1',
        remote: 'origin',
      }),
      expect.anything()
    );
    expect(snapshotSpy).toHaveBeenCalled();
    store.dispose();
  });

  it('reports a successful publish as success when rereading the head fails', async () => {
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');
    const model = store['model'];
    if (!model) throw new Error('checkout model is not bound');
    vi.spyOn(model.states.head, 'refresh').mockRejectedValueOnce(new Error('disconnected'));

    await expect(store.publishCurrentBranch()).resolves.toMatchObject({ success: true });
    expect(mocks.pushRun).toHaveBeenCalledOnce();
    expect(model.states.head.refresh).toHaveBeenCalledOnce();
    store.dispose();
  });

  it('passes an action-selected account to the publish job', async () => {
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');
    await store.publishCurrentBranch({ providerId: 'gitlab', accountId: 'selected' });
    expect(mocks.pushRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'workspace-1',
        remote: 'origin',
        credentialAccount: { providerId: 'gitlab', accountId: 'selected' },
      }),
      expect.anything()
    );
    store.dispose();
  });

  it('refuses publish when the repository has no push remote', async () => {
    mocks.getGitRepositoryStore.mockReturnValue({ pushRemote: null });
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');

    await expect(store.publishCurrentBranch()).resolves.toEqual(
      err({ type: 'no_remote', message: 'This repository has no git remotes.' })
    );
    expect(mocks.pushRun).not.toHaveBeenCalled();
    store.dispose();
  });

  it('names the deleted pinned remote on publish', async () => {
    mocks.getGitRepositoryStore.mockReturnValue({
      pushRemote: null,
      effectiveGitSettings: {
        pushRemote: {
          value: null,
          provenance: { kind: 'broken-setting', staleValue: 'fork' },
        },
      },
    });
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');

    await expect(store.publishCurrentBranch()).resolves.toEqual(
      err({ type: 'no_remote', message: 'Pinned push remote "fork" no longer exists.' })
    );
    expect(mocks.pushRun).not.toHaveBeenCalled();
    store.dispose();
  });

  it('delegates push to the main-process guard in every load state', async () => {
    mocks.getGitRepositoryStore.mockReturnValue({
      pushRemote: null,
      remotesObservation: { kind: 'unavailable' },
      effectiveGitSettings: {
        pushRemote: { value: null, provenance: { kind: 'unresolvable' } },
      },
    });
    mocks.pushRun.mockResolvedValue(
      err({ type: 'no_remote', message: 'Pinned push remote "fork" no longer exists.' })
    );
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');

    // No renderer-side refusal: the wire controller decides, so a project
    // with no pin pushes exactly as on main even while remotes load.
    await expect(store.push()).resolves.toEqual(
      err({ type: 'no_remote', message: 'Pinned push remote "fork" no longer exists.' })
    );
    expect(mocks.pushRun).toHaveBeenCalledOnce();
    store.dispose();
  });

  it.each(['push', 'publishCurrentBranch'] as const)(
    '%s refreshes only known open PRs for the exact pushed fork and branch',
    async (operation) => {
      mocks.getGitRepositoryStore.mockReturnValue({
        pushRemote: { name: 'fork', url: `${forkUrl}.git` },
        pullRequestRepositoryUrl: repositoryUrl,
        canonicalPushRepositoryUrl: forkUrl,
      });
      mocks.getPullRequestsForHead.mockResolvedValue(
        ok({
          prs: [
            { identifier: '#12', status: 'open' },
            { identifier: '#13', status: 'open' },
            { identifier: '#11', status: 'closed' },
          ],
        })
      );
      headState.set(head('feature'));
      const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
      store.start();
      await waitFor(() => store.branchName === 'feature');

      await expect(store[operation]()).resolves.toMatchObject({ success: true });
      await vi.waitFor(() => expect(mocks.refreshPullRequest).toHaveBeenCalledTimes(2));

      expect(mocks.getPullRequestsForHead).toHaveBeenCalledWith({
        repositoryUrl,
        headRepositoryUrl: forkUrl,
        headRefName: 'feature',
      });
      expect(mocks.refreshPullRequest.mock.calls).toEqual([
        [{ repositoryUrl, number: 12, policy: 'force' }],
        [{ repositoryUrl, number: 13, policy: 'force' }],
      ]);
      expect(mocks.refreshRepository).not.toHaveBeenCalled();
      store.dispose();
    }
  );

  it.each([
    ['unknown PR', ok({ prs: [] })],
    ['closed-only PR', ok({ prs: [{ identifier: '#12', status: 'closed' }] })],
    ['invalid identifier', ok({ prs: [{ identifier: null, status: 'open' }] })],
    ['failed cache lookup', err({ type: 'unknown_error' })],
  ])('discovers open PRs after push with %s', async (_description, lookupResult) => {
    mocks.getGitRepositoryStore.mockReturnValue({
      pushRemote: { name: 'fork', url: `${forkUrl}.git` },
      pullRequestRepositoryUrl: repositoryUrl,
      canonicalPushRepositoryUrl: forkUrl,
    });
    mocks.getPullRequestsForHead.mockResolvedValue(lookupResult);
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');

    await expect(store.push()).resolves.toMatchObject({ success: true });
    await vi.waitFor(() => expect(mocks.refreshRepository).toHaveBeenCalledTimes(1));

    expect(mocks.refreshRepository).toHaveBeenCalledWith({ repositoryUrl, policy: 'force' });
    expect(mocks.refreshPullRequest).not.toHaveBeenCalled();
    store.dispose();
  });

  it('discovers PRs without guessing the head repository when push identity is missing', async () => {
    mocks.getGitRepositoryStore.mockReturnValue({
      pushRemote: { name: 'origin', url: 'unrecognized-url' },
      pullRequestRepositoryUrl: repositoryUrl,
      canonicalPushRepositoryUrl: null,
    });
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');

    await expect(store.push()).resolves.toMatchObject({ success: true });
    await vi.waitFor(() => expect(mocks.refreshRepository).toHaveBeenCalledTimes(1));

    expect(mocks.getPullRequestsForHead).not.toHaveBeenCalled();
    expect(mocks.refreshRepository).toHaveBeenCalledWith({ repositoryUrl, policy: 'force' });
    store.dispose();
  });

  it('does not refresh PRs after an unsuccessful push', async () => {
    mocks.getGitRepositoryStore.mockReturnValue({
      pushRemote: { name: 'fork', url: `${forkUrl}.git` },
      pullRequestRepositoryUrl: repositoryUrl,
      canonicalPushRepositoryUrl: forkUrl,
    });
    mocks.pushRun.mockResolvedValue(err({ type: 'git_error', message: 'Push failed' }));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => store.branchName === 'main');

    await expect(store.push()).resolves.toMatchObject({ success: false });

    expect(mocks.getPullRequestsForHead).not.toHaveBeenCalled();
    expect(mocks.refreshPullRequest).not.toHaveBeenCalled();
    expect(mocks.refreshRepository).not.toHaveBeenCalled();
    store.dispose();
  });

  it('projects staged membership before the mutation settles', async () => {
    statusState.set(status('src/index.ts'));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => hasPath(store.unstagedFileChanges, 'src/index.ts'));

    const staging = store.stageFiles(['src/index.ts']);
    await stageStarted.promise;
    try {
      expect(hasPath(store.unstagedFileChanges, 'src/index.ts')).toBe(false);
      expect(hasPath(store.stagedFileChanges, 'src/index.ts')).toBe(true);
    } finally {
      releaseStage.resolve();
      await staging;
      store.dispose();
    }
  });

  it('keeps staged membership while diff metadata catches up', async () => {
    statusState.set(status('src/index.ts'));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => hasPath(store.unstagedFileChanges, 'src/index.ts'));
    const changedFiles = deferred<ReturnType<typeof emptyChangesResult>>();
    mocks.getChangedFiles.mockReturnValue(changedFiles.promise);

    const staging = store.stageFiles(['src/index.ts']);
    await stageStarted.promise;
    releaseStage.resolve();
    await staging;

    expect(hasPath(store.unstagedFileChanges, 'src/index.ts')).toBe(false);
    expect(hasPath(store.stagedFileChanges, 'src/index.ts')).toBe(true);

    changedFiles.resolve(emptyChangesResult());
    await waitFor(() => hasPath(store.stagedFileChanges, 'src/index.ts'));
    expect(hasPath(store.unstagedFileChanges, 'src/index.ts')).toBe(false);
    store.dispose();
  });

  it.each(['stage', 'unstage'] as const)(
    'keeps optimistic membership throughout %s when a watcher invalidates the status read',
    async (direction) => {
      await wire?.dispose();
      const scope = createScope();
      const clock = createManualClock();
      const fetchStarted = deferred<void>();
      const fetched = deferred<CheckoutStatusState>();
      const statusQuery = query({
        initial: direction === 'stage' ? status('src/index.ts') : stagedStatus('src/index.ts'),
        fetch: () => {
          fetchStarted.resolve();
          return fetched.promise;
        },
        scope,
        clock,
        debounceMs: 100,
      });
      wire = createSourceControlWire(statusQuery);
      const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
      store.start();
      await waitFor(() => store.hasData && store.fileChanges.length > 0);
      const membership = () => ({
        staged: hasPath(store.stagedFileChanges, 'src/index.ts'),
        unstaged: hasPath(store.unstagedFileChanges, 'src/index.ts'),
      });
      const transitions: ReturnType<typeof membership>[] = [];
      const stop = autorun(() => {
        const current = membership();
        const previous = transitions.at(-1);
        if (current.staged !== previous?.staged || current.unstaged !== previous?.unstaged) {
          transitions.push(current);
        }
      });
      const before = { staged: direction === 'unstage', unstaged: direction === 'stage' };
      const after = { staged: direction === 'stage', unstaged: direction === 'unstage' };
      try {
        const operation =
          direction === 'stage'
            ? store.stageFiles(['src/index.ts'])
            : store.unstageFiles(['src/index.ts']);
        releaseStage.resolve();
        releaseUnstage.resolve();
        await fetchStarted.promise;
        expect(membership()).toEqual(after);
        statusQuery.invalidate();
        flushStateTurn();
        fetched.resolve(
          direction === 'stage' ? stagedStatus('src/index.ts') : status('src/index.ts')
        );
        await operation;
        expect(membership()).toEqual(after);

        // Let the watcher's debounced follow-up read complete as well.
        await clock.advanceBy(100);
        await statusQuery.refresh();
        await waitFor(() => membership().staged === after.staged);
        expect(transitions).toEqual([before, after]);
      } finally {
        stop();
        store.dispose();
        await scope.dispose();
      }
    }
  );

  it('rolls optimistic staged membership back when the mutation fails', async () => {
    failStage = true;
    statusState.set(status('src/index.ts'));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => hasPath(store.unstagedFileChanges, 'src/index.ts'));

    const staging = store.stageFiles(['src/index.ts']);
    await stageStarted.promise;
    expect(hasPath(store.unstagedFileChanges, 'src/index.ts')).toBe(false);
    expect(hasPath(store.stagedFileChanges, 'src/index.ts')).toBe(true);

    releaseStage.resolve();
    await expect(staging).resolves.toEqual(err({ type: 'git_error', message: 'stage failed' }));
    await waitFor(() => hasPath(store.unstagedFileChanges, 'src/index.ts'));
    expect(hasPath(store.stagedFileChanges, 'src/index.ts')).toBe(false);
    store.dispose();
  });

  it('projects unstaged membership before the mutation settles', async () => {
    statusState.set(stagedStatus('src/index.ts'));
    const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
    store.start();
    await waitFor(() => hasPath(store.stagedFileChanges, 'src/index.ts'));

    const unstaging = store.unstageFiles(['src/index.ts']);
    await unstageStarted.promise;
    try {
      expect(hasPath(store.stagedFileChanges, 'src/index.ts')).toBe(false);
      expect(hasPath(store.unstagedFileChanges, 'src/index.ts')).toBe(true);
    } finally {
      releaseUnstage.resolve();
      await unstaging;
      store.dispose();
    }
  });
});

/** A started store, and the live states its remote model feeds it. */
async function startedStore() {
  const store = new GitCheckoutStore('project-1', 'workspace-1', '/repo');
  store.start();
  await waitFor(() => store.hasData);
  const live = (name: 'status' | 'head') => {
    const model = store['model'];
    if (!model) throw new Error('checkout model is not bound');
    return model.states[name] as unknown as Cell<unknown>;
  };
  return { store, live };
}

function createSourceControlWire(statusQuery?: Query<CheckoutStatusState>) {
  const repositoryProvider = expose(sourceControlContract.repository.model, {
    refs: cell({ branches: [], tags: [], remoteHeads: [] }),
    remotes: cell({ remotes: [] }),
  });
  const checkoutProvider = expose(
    sourceControlContract.checkout.model,
    {
      status: statusQuery ?? statusState,
      head: headState,
    },
    {
      mutations: {
        async stage(context) {
          stageStarted.resolve();
          await releaseStage.promise;
          if (failStage) return err({ type: 'git_error', message: 'stage failed' });
          const path = context.input.paths[0];
          if (!path) return ok<void>();
          const revision = statusQuery
            ? statusQuery.refresh({ mutationIds: [context.mutationId] })
            : statusState.set(stagedStatus(path), { mutationIds: [context.mutationId] });
          await context.observed('status', revision);
          return ok<void>();
        },
        async unstage(context) {
          unstageStarted.resolve();
          await releaseUnstage.promise;
          const path = context.input.paths[0];
          if (!path) return ok<void>();
          const revision = statusQuery
            ? statusQuery.refresh({ mutationIds: [context.mutationId] })
            : statusState.set(status(path), { mutationIds: [context.mutationId] });
          await context.observed('status', revision);
          return ok<void>();
        },
        async stageAll() {
          return ok<void>();
        },
        async unstageAll() {
          return ok<void>();
        },
        async revert() {
          return ok<void>();
        },
        async revertAll() {
          return ok<void>();
        },
        async commit() {
          return ok({ hash: 'abc123' });
        },
      },
    }
  );

  return createTestWire(sourceControlContract, {
    repository: {
      model: repositoryProvider,
      listWorktrees: vi.fn(),
      getDefaultBranch: vi.fn(),
      deletePrRef: vi.fn(),
      fetch: { run: vi.fn() },
    },
    checkout: {
      model: checkoutProvider,
      getChangedFiles: mocks.getChangedFiles,
      getFile: vi.fn(),
      download: vi.fn(),
      getLog: vi.fn(),
      getCommit: vi.fn(),
      getCommitFiles: vi.fn(),
      blame: vi.fn(),
      push: { run: mocks.pushRun },
      publish: { run: mocks.pushRun },
      pull: { run: vi.fn() },
    },
  } as never);
}

function head(
  name: string,
  upstream: CheckoutUpstream = {
    kind: 'remote',
    remote: 'origin',
    mergeRef: localBranchRefSchema.parse(`refs/heads/${name}`),
    tracking: {
      kind: 'resolved',
      ref: remoteBranchRefSchema.parse(`refs/remotes/origin/${name}`),
      oid: '1234567890123456789012345678901234567890',
      ahead: 2,
      behind: 1,
    },
  }
): CheckoutHeadState {
  return {
    kind: 'branch',
    ref: localBranchRefSchema.parse(`refs/heads/${name}`),
    oid: '1234567890123456789012345678901234567890',
    upstream,
  };
}

function status(changedPath?: string): CheckoutStatusState {
  const entries: Extract<CheckoutStatusState, { kind: 'ok' }>['entries'] = {};
  if (changedPath) {
    const path = changedPath as keyof typeof entries;
    entries[path] = {
      path,
      index: 'unmodified',
      worktree: 'modified',
      isConflicted: false,
    };
  }
  return {
    kind: 'ok',
    entries,
    summary: {
      staged: 0,
      unstaged: changedPath ? 1 : 0,
      conflicted: 0,
      untracked: 0,
    },
    operation: 'none',
  };
}

function untrackedStatus(paths: string[]): CheckoutStatusState {
  const entries: Extract<CheckoutStatusState, { kind: 'ok' }>['entries'] = {};
  for (const changedPath of paths) {
    const path = portablePath(changedPath);
    entries[path] = { path, index: 'untracked', worktree: 'untracked', isConflicted: false };
  }
  return {
    kind: 'ok',
    entries,
    summary: { staged: 0, unstaged: 0, conflicted: 0, untracked: paths.length },
    operation: 'none',
  };
}

function stagedStatus(changedPath: string): CheckoutStatusState {
  const path = portablePath(changedPath);
  return {
    kind: 'ok',
    entries: {
      [path]: {
        path,
        index: 'modified',
        worktree: 'unmodified',
        isConflicted: false,
      },
    },
    summary: { staged: 1, unstaged: 0, conflicted: 0, untracked: 0 },
    operation: 'none',
  };
}

function emptyChangesResult() {
  return ok({ files: [] });
}

function hasPath(changes: readonly { path: string }[], path: string): boolean {
  return changes.some((change) => change.path === path);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 50; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushStateTurn();
    if (predicate()) return;
  }
  expect(predicate()).toBe(true);
}
