import type {
  CheckoutHeadState,
  CheckoutStatusState,
  GitRefsState,
  GitRemotesState,
} from '@emdash/core/runtimes/git/api';
import { localBranchRefSchema, remoteBranchRefSchema } from '@emdash/core/runtimes/git/api';
import { ok } from '@emdash/shared';
import type * as ConcurrencyModule from '@emdash/shared/concurrency';
import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import type * as WireStateModule from '@emdash/wire/state';
import { cell, expose, flushStateTurn, type Revision } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { observable } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectHostAccess,
  ProjectHostAccessState,
} from '@core/features/projects/api/browser/stores/project-context';
import type { ProjectSettingsStore } from '@core/features/projects/api/browser/stores/project-settings-store';
import type * as SourceControlClientModule from '@core/features/source-control/api/browser/client';
import type { StoredProjectGitSettings } from '@core/primitives/project-settings/api';
import { sourceControlContract } from '../..';
import { GitRepositoryStore } from './git-repository-store';

const mocks = vi.hoisted(() => ({
  getDefaultBranch: vi.fn(),
  fetchRun: vi.fn(),
  resolveProvider: vi.fn(),
  refreshPullRequestsRegistration: vi.fn(),
  refreshRepository: vi.fn(),
  sourceControlClient: vi.fn(),
  storeScopes: [] as Array<{ disposed: boolean }>,
  storeRemotes: [] as Array<{ disposed: boolean }>,
}));

// Records the scopes and remotes the store creates, so tests can tell live ones from disposed.
vi.mock('@emdash/shared/concurrency', async (importOriginal) => {
  const actual = await importOriginal<typeof ConcurrencyModule>();
  return {
    ...actual,
    createScope: (...args: Parameters<typeof actual.createScope>) => {
      const scope = actual.createScope(...args);
      if (args[0]?.label?.startsWith('git-repository-store:')) mocks.storeScopes.push(scope);
      return scope;
    },
  };
});

vi.mock('@emdash/wire/state', async (importOriginal) => {
  const actual = await importOriginal<typeof WireStateModule>();
  return {
    ...actual,
    remote: ((...args: Parameters<typeof actual.remote>) => {
      const created = actual.remote(...args);
      const record = { disposed: false };
      mocks.storeRemotes.push(record);
      const dispose = created.dispose.bind(created);
      created.dispose = async () => {
        record.disposed = true;
        await dispose();
      };
      return created;
    }) as typeof actual.remote,
  };
});

vi.mock('@core/features/projects/api/browser/client', () => ({
  getProjectsWireClient: async () => ({
    refreshPullRequestsRegistration: mocks.refreshPullRequestsRegistration,
  }),
}));

vi.mock('@core/services/pull-requests/api', () => ({
  getPullRequestsRuntimeClient: async () => ({
    refreshRepository: mocks.refreshRepository,
  }),
}));

let refsState: ReturnType<typeof cell<GitRefsState>>;
let remotesState: ReturnType<typeof cell<GitRemotesState>>;
let wire: ReturnType<typeof createSourceControlWire> | undefined;

vi.mock('@core/features/source-control/api/browser/client', async (importOriginal) => {
  const actual = await importOriginal<typeof SourceControlClientModule>();
  return {
    ...actual,
    getSourceControlClient: () => mocks.sourceControlClient(),
  };
});

vi.mock('@core/features/repository/api/client', () => ({
  getRepositoryClient: async () => ({ resolveProvider: mocks.resolveProvider }),
}));

const origin = { name: 'origin', url: 'https://github.com/example/repo.git' };

function refs(overrides: Partial<GitRefsState> = {}): GitRefsState {
  return { branches: [], tags: [], remoteHeads: [], ...overrides };
}

function localBranch(name: string, oid: string) {
  return { type: 'local' as const, ref: localBranchRefSchema.parse(`refs/heads/${name}`), oid };
}

function remoteBranch(remote: typeof origin, name: string, oid: string) {
  return {
    type: 'remote' as const,
    ref: remoteBranchRefSchema.parse(`refs/remotes/${remote.name}/${name}`),
    remote,
    oid,
  };
}

function settingsStore(storedGitSettings: StoredProjectGitSettings | null): ProjectSettingsStore {
  return {
    domains: {
      gitIdentity: { stored: storedGitSettings ?? {} },
    },
  } as unknown as ProjectSettingsStore;
}

async function startStore(stored: StoredProjectGitSettings | null = null, clock?: ManualClock) {
  const store = new GitRepositoryStore(
    'project-1',
    settingsStore(stored),
    projectHostAccess({ kind: 'ready', hostGeneration: 1 }).host,
    clock
  );
  store.start();
  await waitFor(() => !store.loading);
  return store;
}

function projectHostAccess(initial: ProjectHostAccessState) {
  const state = observable.box(initial, { deep: false });
  const host: ProjectHostAccess = {
    get state() {
      return state.get();
    },
    get liveAction() {
      const current = state.get();
      return current.kind === 'ready'
        ? { kind: 'enabled' as const }
        : { kind: 'disabled' as const, state: current };
    },
    observe(observation) {
      if (observation.kind === 'never-observed') return { kind: 'unavailable' };
      return state.get().kind === 'ready'
        ? { kind: 'fresh', value: observation.value, observedAt: observation.observedAt }
        : { kind: 'stale', value: observation.value, observedAt: observation.observedAt };
    },
    requireLive: vi.fn(),
    recover: vi.fn(),
  };
  return { host, state };
}

describe('GitRepositoryStore', () => {
  beforeEach(() => {
    refsState = cell(refs());
    remotesState = cell({ remotes: [] });
    mocks.getDefaultBranch.mockResolvedValue(ok({ branch: null }));
    mocks.resolveProvider.mockResolvedValue({ success: false, error: { type: 'no_remote' } });
    wire = createSourceControlWire();
    mocks.sourceControlClient.mockImplementation(async () => wire!.client);
    mocks.storeScopes.length = 0;
    mocks.storeRemotes.length = 0;
  });

  afterEach(async () => {
    await wire?.dispose();
    wire = undefined;
    vi.clearAllMocks();
  });

  it('timestamps Git observations through the injected clock', async () => {
    const store = await startStore(null, createManualClock(1_786_000_000_000));

    expect(store.refsObservation).toMatchObject({ observedAt: 1_786_000_000_000 });
    expect(store.remotesObservation).toMatchObject({ observedAt: 1_786_000_000_000 });
    store.dispose();
  });

  describe('with zero remotes', () => {
    it('answers null remotes with unresolvable provenance instead of fabricating origin', async () => {
      const store = await startStore();

      expect(store.baseRemote).toBeNull();
      expect(store.pushRemote).toBeNull();
      expect(store.effectiveGitSettings.baseRemote).toEqual({
        value: null,
        provenance: { kind: 'unresolvable' },
      });
      expect(store.effectiveGitSettings.pushRemote).toEqual({
        value: null,
        provenance: { kind: 'unresolvable' },
      });
      expect(store.canonicalRepositoryUrl).toBeNull();
      expect(store.canonicalPushRepositoryUrl).toBeNull();
      store.dispose();
    });

    it('refuses fetch with an honest no_remote error instead of a raw git failure', async () => {
      const store = await startStore();

      const fetchResult = await store.fetchRemote();
      expect(fetchResult.success).toBe(false);
      if (!fetchResult.success) expect(fetchResult.error.type).toBe('no_remote');

      expect(mocks.fetchRun).not.toHaveBeenCalled();
      store.dispose();
    });

    it('passes an action-selected account to the fetch job', async () => {
      remotesState.set({ remotes: [origin] });
      mocks.fetchRun.mockResolvedValue(ok({ output: '' }));
      const store = await startStore();
      await store.fetchRemote({ providerId: 'github', accountId: 'selected' });
      expect(mocks.fetchRun).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'project-1',
          remote: 'origin',
          credentialAccount: { providerId: 'github', accountId: 'selected' },
        }),
        expect.anything()
      );
      store.dispose();
    });

    it('forwards refspec and fetch options to the fetch job', async () => {
      remotesState.set({ remotes: [origin] });
      mocks.fetchRun.mockResolvedValue(ok({ output: '' }));
      const store = await startStore();
      await store.fetchRemote(undefined, {
        refspec: '+refs/pull/7/head:refs/emdash/pr/7/head',
        noTags: true,
      });
      expect(mocks.fetchRun).toHaveBeenCalledWith(
        expect.objectContaining({
          remote: 'origin',
          refspec: '+refs/pull/7/head:refs/emdash/pr/7/head',
          noTags: true,
        }),
        expect.anything()
      );
      store.dispose();
    });

    it('fetches an explicitly selected remote', async () => {
      remotesState.set({ remotes: [origin] });
      mocks.fetchRun.mockResolvedValue(ok({ output: '' }));
      const store = await startStore();

      await store.fetchRemote(undefined, { remote: 'fork' });

      expect(mocks.fetchRun).toHaveBeenCalledWith(
        expect.objectContaining({ remote: 'fork' }),
        expect.anything()
      );
      store.dispose();
    });

    it('still resolves a default branch from well-known local branches', async () => {
      refsState.set(refs({ branches: [localBranch('main', 'a')] }));
      const store = await startStore();

      expect(store.defaultBranch).toEqual({
        type: 'local',
        ref: 'refs/heads/main',
        oid: 'a',
      });
      expect(store.defaultBranchRef).toEqual({ type: 'local', branch: 'main' });
      expect(store.effectiveGitSettings.defaultBranch.provenance).toEqual({
        kind: 'inferred',
        from: 'well-known local branch',
      });
      store.dispose();
    });
  });

  it('surfaces a stale push-remote pin as broken-setting instead of silently substituting', async () => {
    remotesState.set({ remotes: [origin] });
    const store = await startStore({ pushRemote: 'fork' });

    expect(store.pushRemote).toBeNull();
    expect(store.effectiveGitSettings.pushRemote).toEqual({
      value: null,
      provenance: { kind: 'broken-setting', staleValue: 'fork' },
    });
    expect(store.canonicalPushRepositoryUrl).toBeNull();
    store.dispose();
  });

  it('does not mark a pinned remote as deleted before remotes load', () => {
    const store = new GitRepositoryStore(
      'project-1',
      settingsStore({ pushRemote: 'fork' }),
      projectHostAccess({ kind: 'ready', hostGeneration: 1 }).host
    );

    expect(store.effectiveGitSettings.pushRemote).toEqual({
      value: null,
      provenance: { kind: 'unresolvable' },
    });
    store.dispose();
  });

  it('maps the default branch from the refs-state remote HEAD onto the live branch objects', async () => {
    remotesState.set({ remotes: [origin] });
    refsState.set(
      refs({
        branches: [remoteBranch(origin, 'develop', 'b'), remoteBranch(origin, 'main', 'c')],
        remoteHeads: [
          { remote: 'origin', ref: remoteBranchRefSchema.parse('refs/remotes/origin/develop') },
        ],
      })
    );
    const store = await startStore();

    expect(store.defaultBranch).toEqual({
      type: 'remote',
      ref: 'refs/remotes/origin/develop',
      remote: origin,
      oid: 'b',
    });
    expect(store.defaultBranchRef).toEqual({ type: 'remote', branch: 'develop', remote: origin });
    expect(store.effectiveGitSettings.defaultBranch.provenance).toEqual({
      kind: 'inferred',
      from: 'remote HEAD',
    });
    store.dispose();
  });

  it('fills the base remote HEAD fact from the async lookup when refs do not know it', async () => {
    mocks.getDefaultBranch.mockResolvedValue(ok({ branch: 'develop' }));
    remotesState.set({ remotes: [origin] });
    refsState.set(
      refs({
        branches: [remoteBranch(origin, 'develop', 'b'), remoteBranch(origin, 'main', 'c')],
      })
    );
    const store = await startStore();

    await store.gitDefaultBranchInfo.load();
    await waitFor(() => store.repoFacts.remotes[0]?.headBranch === 'develop');

    expect(mocks.getDefaultBranch.mock.calls.at(0)?.[0]).toMatchObject({ remote: 'origin' });
    expect(store.defaultBranch).toEqual({
      type: 'remote',
      ref: 'refs/remotes/origin/develop',
      remote: origin,
      oid: 'b',
    });
    store.dispose();
  });

  it('retains Git and provider observations through degradation and retry', async () => {
    refsState.set(refs({ branches: [localBranch('main', 'a')] }));
    remotesState.set({ remotes: [origin] });
    mocks.resolveProvider.mockResolvedValue(
      ok({
        provider: 'github',
        host: 'github.com',
        repositoryUrl: 'https://github.com/example/repo',
        nameWithOwner: 'example/repo',
        capabilities: { pullRequests: true, issues: true },
      })
    );
    const access = projectHostAccess({ kind: 'ready', hostGeneration: 1 });
    const store = new GitRepositoryStore('project-1', settingsStore(null), access.host);

    expect(store.refsObservation).toEqual({ kind: 'unavailable' });
    expect(store.remotesObservation).toEqual({ kind: 'unavailable' });
    store.start();
    await waitFor(() => !store.loading);
    await store.providerRepositoryInfo.load();
    expect(store.refsObservation).toMatchObject({
      kind: 'fresh',
      value: { branches: [{ ref: 'refs/heads/main' }] },
    });
    expect(store.providerRepositoryObservation).toMatchObject({
      kind: 'fresh',
      value: { success: true },
    });

    access.state.set({
      kind: 'degraded',
      situation: 'offline',
      recovery: 'automatic',
    });
    expect(store.refsObservation).toMatchObject({
      kind: 'stale',
      value: { branches: [{ ref: 'refs/heads/main' }] },
    });
    expect(store.remotesObservation).toMatchObject({
      kind: 'stale',
      value: { remotes: [origin] },
    });
    expect(store.providerRepositoryObservation).toMatchObject({
      kind: 'stale',
      value: { success: true },
    });

    await store.retry();
    expect(store.refsObservation).toMatchObject({
      kind: 'stale',
      value: { branches: [{ ref: 'refs/heads/main' }] },
    });
    expect(store.remotesObservation).toMatchObject({
      kind: 'stale',
      value: { remotes: [origin] },
    });

    access.state.set({ kind: 'ready', hostGeneration: 2 });
    await waitFor(() => store.refsObservation.kind === 'fresh');
    expect(store.refsObservation).toMatchObject({
      kind: 'fresh',
      value: { branches: [{ ref: 'refs/heads/main' }] },
    });
    store.dispose();
  });

  describe('adding a remote', () => {
    beforeEach(() => {
      mocks.fetchRun.mockResolvedValue(ok({ output: '' }));
    });

    it('lets fetchRemote use the new remote as soon as addRemote resolves', async () => {
      const store = await startStore();
      expect(store.baseRemote).toBeNull();

      const added = await store.addRemote(origin.name, origin.url);
      expect(added.success).toBe(true);
      const fetched = await store.fetchRemote();

      expect(fetched.success).toBe(true);
      expect(mocks.fetchRun).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: 'project-1', remote: 'origin' }),
        expect.anything()
      );
      store.dispose();
    });

    it('rereads the remotes when the replica did not settle on the new remote', async () => {
      const store = await startStore();
      const model = store['model'];
      if (!model) throw new Error('repository model is not bound');
      // The replica timed out waiting for the mutation's cursor (for example while
      // reconnecting): the remote exists on the host but no update has arrived yet.
      vi.spyOn(model.mutations, 'addRemote').mockImplementation(async () => ({
        result: ok({
          data: { remoteAdded: true, remoteListRefreshed: true },
          cursors: [],
          settled: false,
        }),
        settled: Promise.resolve(),
      }));
      const refreshRemotes = model.states.remotes.refresh.bind(model.states.remotes);
      vi.spyOn(model.states.remotes, 'refresh').mockImplementation(async () => {
        remotesState.set({ remotes: [origin] });
        await refreshRemotes();
      });

      const added = await store.addRemote(origin.name, origin.url);
      expect(added.success).toBe(true);
      const fetched = await store.fetchRemote();

      expect(fetched.success).toBe(true);
      expect(mocks.fetchRun).toHaveBeenCalledWith(
        expect.objectContaining({ remote: 'origin' }),
        expect.anything()
      );
      store.dispose();
    });
  });

  describe('when rereading the remotes fails after the mutation committed', () => {
    it.each(['addRemote', 'removeRemote'] as const)('%s still reports success', async (name) => {
      const store = await startStore();
      const model = store['model'];
      if (!model) throw new Error('repository model is not bound');
      vi.spyOn(model.mutations, name).mockImplementation(async () => {
        const data =
          name === 'addRemote'
            ? { remoteAdded: true as const, remoteListRefreshed: true }
            : undefined;
        return {
          result: ok({ data, cursors: [], settled: false }),
          settled: Promise.resolve(),
        } as never;
      });
      vi.spyOn(model.states.remotes, 'refresh').mockRejectedValue(new Error('disconnected'));

      const result =
        name === 'addRemote'
          ? await store.addRemote(origin.name, origin.url)
          : await store.removeRemote(origin.name);

      expect(result.success).toBe(true);
      expect(model.states.remotes.refresh).toHaveBeenCalledTimes(1);
      store.dispose();
    });
  });

  describe('removing a remote', () => {
    it('leaves no remote behind once removeRemote resolves', async () => {
      const store = await startStore();
      await store.addRemote(origin.name, origin.url);
      expect(store.remotes.map(({ name }) => name)).toEqual(['origin']);

      const removed = await store.removeRemote(origin.name);

      expect(removed.success).toBe(true);
      // The changes panel offers "Add Remote" exactly when this list is empty.
      expect(store.remotes).toEqual([]);
      expect(store.baseRemote).toBeNull();
      store.dispose();
    });

    it('rereads the remotes when the replica did not settle on the removal', async () => {
      remotesState.set({ remotes: [origin] });
      const store = await startStore();
      const model = store['model'];
      if (!model) throw new Error('repository model is not bound');
      vi.spyOn(model.mutations, 'removeRemote').mockImplementation(async () => ({
        result: ok({ data: undefined, cursors: [], settled: false }),
        settled: Promise.resolve(),
      }));
      const refreshRemotes = model.states.remotes.refresh.bind(model.states.remotes);
      vi.spyOn(model.states.remotes, 'refresh').mockImplementation(async () => {
        remotesState.set({ remotes: [] });
        await refreshRemotes();
      });

      const removed = await store.removeRemote(origin.name);

      expect(removed.success).toBe(true);
      expect(store.remotes).toEqual([]);
      store.dispose();
    });

    it('forwards deletePrRef through the repository procedure', async () => {
      const store = await startStore();
      const result = await store.deletePrRef(42);
      expect(result).toEqual(ok(undefined));
      store.dispose();
    });
  });
  it('refreshes main registration, reloads routing, and forces PR sync in refreshPullRequests', async () => {
    const repositoryUrl = 'https://gitlab.example.com/acme/repo';
    mocks.refreshPullRequestsRegistration.mockResolvedValueOnce(undefined);
    mocks.resolveProvider.mockResolvedValueOnce(
      ok({
        provider: 'gitlab',
        repositoryUrl,
        host: 'gitlab.example.com',
        owner: 'acme',
        repo: 'repo',
        capabilities: { pullRequests: true },
      })
    );
    mocks.refreshRepository.mockResolvedValueOnce(ok());

    const store = new GitRepositoryStore(
      'project-1',
      settingsStore(null),
      projectHostAccess({ kind: 'ready', hostGeneration: 1 }).host
    );

    const result = await store.refreshPullRequests();
    expect(result).toEqual(ok());
    expect(mocks.refreshPullRequestsRegistration).toHaveBeenCalledExactlyOnceWith({
      projectId: 'project-1',
    });
    expect(mocks.resolveProvider).toHaveBeenCalledOnce();
    expect(mocks.refreshRepository).toHaveBeenCalledExactlyOnceWith({
      repositoryUrl,
      policy: 'force',
    });
    store.dispose();
  });

  describe('after a failed start', () => {
    function newStore() {
      const store = new GitRepositoryStore(
        'project-1',
        settingsStore(null),
        projectHostAccess({ kind: 'ready', hostGeneration: 1 }).host
      );
      const bind = vi.spyOn(store as unknown as { bindRuntime(): Promise<void> }, 'bindRuntime');
      return { store, bind };
    }

    it('loads on a later refresh instead of keeping the failure', async () => {
      remotesState.set({ remotes: [origin] });
      mocks.sourceControlClient.mockRejectedValueOnce(new Error('git branch -a failed'));
      const { store, bind } = newStore();
      store.start();
      await waitFor(() => !store.loading);
      expect(store.remotes).toEqual([]);
      expect(bind).toHaveBeenCalledOnce();

      store.refreshRemote();
      await waitFor(() => store.remotes.length === 1);

      expect(bind).toHaveBeenCalledTimes(2);
      expect(store.baseRemote?.name).toBe('origin');
      store.dispose();
    });

    it('lets fetchRemote load the remotes before deciding there is none', async () => {
      remotesState.set({ remotes: [origin] });
      mocks.fetchRun.mockResolvedValue(ok({ output: '' }));
      mocks.sourceControlClient.mockRejectedValueOnce(new Error('git branch -a failed'));
      const { store } = newStore();
      store.start();
      await waitFor(() => !store.loading);

      const result = await store.fetchRemote();

      expect(result.success).toBe(true);
      expect(mocks.fetchRun).toHaveBeenCalledWith(
        expect.objectContaining({ remote: 'origin' }),
        expect.anything()
      );
      store.dispose();
    });

    it('shares one attempt between concurrent callers and starts one new attempt after it', async () => {
      remotesState.set({ remotes: [origin] });
      let failFirst!: (error: Error) => void;
      mocks.sourceControlClient.mockImplementationOnce(
        () => new Promise((_resolve, reject) => (failFirst = reject))
      );
      const { store, bind } = newStore();
      store.start();
      const first = store.resync();
      const second = store.resync();
      expect(bind).toHaveBeenCalledOnce();

      failFirst(new Error('git branch -a failed'));
      await Promise.all([first, second]);
      expect(bind).toHaveBeenCalledOnce();
      expect(store.remotes).toEqual([]);

      const third = store.resync();
      const fourth = store.resync();
      expect(bind).toHaveBeenCalledTimes(2);
      await Promise.all([third, fourth]);

      expect(bind).toHaveBeenCalledTimes(2);
      expect(store.remotes.map((remote) => remote.name)).toEqual(['origin']);
      store.dispose();
    });

    /** Makes the next client lookup wait until the test settles it. */
    function holdNextBind() {
      let settle!: (outcome: 'fail' | 'succeed') => void;
      mocks.sourceControlClient.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            settle = (outcome) =>
              outcome === 'fail'
                ? reject(new Error('git branch -a failed'))
                : resolve(wire!.client);
          })
      );
      return (outcome: 'fail' | 'succeed') => settle(outcome);
    }

    const liveScopes = () => mocks.storeScopes.filter((scope) => !scope.disposed).length;

    it('asks for the provider again once the store loads after a failed start', async () => {
      remotesState.set({ remotes: [origin] });
      const repository = {
        provider: 'github',
        host: 'github.com',
        repositoryUrl: 'https://github.com/example/repo',
        nameWithOwner: 'example/repo',
        capabilities: { pullRequests: true, issues: true },
      };
      mocks.resolveProvider
        .mockRejectedValueOnce(new Error('Repository facts are temporarily unavailable.'))
        .mockResolvedValue(ok(repository));
      mocks.sourceControlClient.mockRejectedValueOnce(new Error('git branch -a failed'));
      const { store } = newStore();
      store.start();
      await store.providerRepositoryInfo.load();
      await waitFor(() => !store.loading);
      expect(store.providerRepository).toBeNull();

      await store.resync();
      await waitFor(() => store.providerRepository !== null);

      expect(mocks.resolveProvider).toHaveBeenCalledTimes(2);
      expect(store.pullRequestRepositoryUrl).toBe('https://github.com/example/repo');
      store.dispose();
    });

    it('keeps the retry attempt when the attempt it superseded fails later', async () => {
      remotesState.set({ remotes: [origin] });
      const settleFirst = holdNextBind();
      const settleSecond = holdNextBind();
      const { store, bind } = newStore();
      store.start();
      const retrying = store.retry();
      await waitFor(() => bind.mock.calls.length === 2);

      settleFirst('fail');
      await waitFor(() => mocks.storeScopes[0]?.disposed === true);
      // The superseded failure neither reports an error nor frees a new bind.
      expect(store.loading).toBe(true);
      void store.resync();
      expect(bind).toHaveBeenCalledTimes(2);

      settleSecond('succeed');
      await retrying;
      await waitFor(() => store.remotes.length === 1);
      expect(bind).toHaveBeenCalledTimes(2);
      expect(liveScopes()).toBe(1);
      store.dispose();
    });

    it('disposes the superseded attempt when both attempts succeed', async () => {
      remotesState.set({ remotes: [origin] });
      const settleFirst = holdNextBind();
      const { store, bind } = newStore();
      store.start();
      const retrying = store.retry();
      await retrying;
      expect(store.remotes.map((remote) => remote.name)).toEqual(['origin']);

      settleFirst('succeed');
      await waitFor(() => mocks.storeScopes[0]?.disposed === true);

      expect(bind).toHaveBeenCalledTimes(2);
      expect(liveScopes()).toBe(1);
      expect(mocks.storeRemotes.filter((remote) => !remote.disposed)).toHaveLength(1);
      expect(store.remotes.map((remote) => remote.name)).toEqual(['origin']);
      store.dispose();
    });

    it('writes nothing and disposes everything when disposed during a start', async () => {
      remotesState.set({ remotes: [origin] });
      const settleFirst = holdNextBind();
      const { store } = newStore();
      store.start();
      await waitFor(() => mocks.storeScopes.length === 1);
      store.dispose();

      settleFirst('succeed');
      await waitFor(() => mocks.storeScopes[0]?.disposed === true);

      expect(liveScopes()).toBe(0);
      expect(mocks.storeRemotes.every((remote) => remote.disposed)).toBe(true);
      expect(store.remotes).toEqual([]);
    });

    it('reports a failed load from fetchRemote instead of a missing remote', async () => {
      remotesState.set({ remotes: [origin] });
      mocks.sourceControlClient
        .mockRejectedValueOnce(new Error('git branch -a failed'))
        .mockRejectedValueOnce(new Error('git branch -a failed again'));
      const { store, bind } = newStore();
      store.start();
      await waitFor(() => !store.loading);

      const result = await store.fetchRemote();

      expect(bind).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        success: false,
        error: { type: 'git_error', message: 'git branch -a failed again' },
      });
      expect(mocks.fetchRun).not.toHaveBeenCalled();
      store.dispose();
    });

    it('does not bind from fetchRemote before start or while the host is not ready', async () => {
      const { store: unstarted, bind: unstartedBind } = newStore();
      const notStarted = await unstarted.fetchRemote();
      expect(unstartedBind).not.toHaveBeenCalled();
      expect(notStarted.success).toBe(false);
      unstarted.dispose();

      mocks.sourceControlClient.mockRejectedValueOnce(new Error('host went away'));
      const access = projectHostAccess({ kind: 'ready', hostGeneration: 1 });
      const store = new GitRepositoryStore('project-1', settingsStore(null), access.host);
      const bind = vi.spyOn(store as unknown as { bindRuntime(): Promise<void> }, 'bindRuntime');
      store.start();
      await waitFor(() => !store.loading);
      access.state.set({ kind: 'degraded', situation: 'offline' } as ProjectHostAccessState);

      const result = await store.fetchRemote();

      expect(bind).toHaveBeenCalledOnce();
      expect(result).toEqual({
        success: false,
        error: { type: 'git_error', message: 'host went away' },
      });
      store.dispose();
    });
  });
});

function createSourceControlWire() {
  const repositoryProvider = expose(
    sourceControlContract.repository.model,
    { refs: refsState, remotes: remotesState },
    {
      mutations: {
        // Mirrors the Git runtime: the remote list is re-read after `git remote add`
        // returns, and the mutation resolves once that list has been published.
        addRemote: async (context) => {
          const revision = new Promise<Revision>((resolve) => {
            setTimeout(() =>
              resolve(
                remotesState.update(
                  (previous) => ({ remotes: [...previous.remotes, context.input] }),
                  { mutationIds: [context.mutationId] }
                )
              )
            );
          });
          await context.observed('remotes', revision);
          return ok({ remoteAdded: true, remoteListRefreshed: true });
        },
        removeRemote: async (context) => {
          const revision = remotesState.update(
            (previous) => ({
              remotes: previous.remotes.filter(({ name }) => name !== context.input.name),
            }),
            { mutationIds: [context.mutationId] }
          );
          await context.observed('remotes', revision);
          return ok(undefined);
        },
      },
    }
  );
  const checkoutProvider = expose(sourceControlContract.checkout.model, {
    status: cell<CheckoutStatusState>({
      kind: 'ok',
      entries: {},
      summary: { staged: 0, unstaged: 0, conflicted: 0, untracked: 0 },
      operation: 'none',
    }),
    head: cell<CheckoutHeadState>({
      kind: 'branch',
      ref: localBranchRefSchema.parse('refs/heads/main'),
      oid: '1234567890123456789012345678901234567890',
      upstream: { kind: 'none' },
    }),
  });

  return createTestWire(sourceControlContract, {
    repository: {
      model: repositoryProvider,
      listWorktrees: vi.fn(),
      getDefaultBranch: mocks.getDefaultBranch,
      deletePrRef: vi.fn(async () => ok(undefined)),
      fetch: { run: mocks.fetchRun },
    },
    checkout: {
      model: checkoutProvider,
      getChangedFiles: vi.fn(),
      getFile: vi.fn(),
      download: vi.fn(),
      getLog: vi.fn(),
      getCommit: vi.fn(),
      getCommitFiles: vi.fn(),
      blame: vi.fn(),
      push: { run: vi.fn() },
      publish: { run: vi.fn() },
      pull: { run: vi.fn() },
    },
  } as never);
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
