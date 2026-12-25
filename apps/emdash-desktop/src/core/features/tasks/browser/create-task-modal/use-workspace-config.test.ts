import type { GitBranchRef } from '@emdash/core/runtimes/git/api';
import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceConfigState } from '@core/features/tasks/api/browser/create-task-modal/use-workspace-config';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const pushOnCreateMock = vi.hoisted(() => ({ current: true }));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: { pushOnCreate: pushOnCreateMock.current } }),
}));

// The hook reads the resolved base and push remotes from the repository store;
// individual tests null them out to exercise the honest no-remote degrade.
const repositoryStoreMock = vi.hoisted(() => ({
  current: {
    baseRemote: { name: 'origin', url: 'https://github.com/acme/repo.git' },
    pushRemote: { name: 'fork', url: 'https://github.com/me/repo.git' },
  } as {
    remotes?: { name: string }[];
    baseRemote: { name: string; url: string } | null;
    pushRemote: { name: string; url: string } | null;
    effectiveGitSettings?: {
      pushRemote: { provenance: { kind: string; staleValue?: string } };
    };
  } | null,
}));

// `remotesLoaded: false` models the window before the repository's remote list arrives.
const remotesLoadedMock = vi.hoisted(() => ({ current: true }));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () =>
    repositoryStoreMock.current && {
      ...repositoryStoreMock.current,
      effectiveGitSettings: repositoryStoreMock.current.effectiveGitSettings,
      remotesObservation: { kind: remotesLoadedMock.current ? 'fresh' : 'unavailable' },
    },
}));
// The real module transitively imports monaco, which cannot load in the node project.
// Mirror the registry-backed resolved file-handling domain consumed by the preview.
const projectConfigMock = vi.hoisted(() => ({ preservePatterns: ['.env'] as string[] }));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectSettingsStore: () => ({
    domains: {
      fileHandling: {
        resolved: {
          preservePatterns: { value: projectConfigMock.preservePatterns, from: 'personal' },
        },
      },
    },
  }),
}));

const workspaceOptionsMock = vi.hoisted(() => ({ current: [] as Record<string, unknown>[] }));
vi.mock('@core/features/tasks/api/browser/create-task-modal/use-project-workspace-options', () => ({
  useProjectWorkspaceOptions: () => ({ data: workspaceOptionsMock.current, isLoading: false }),
}));

const branchNameMock = vi.hoisted(() => ({
  current: 'generated-task-branch',
  prefixPending: false,
  taken: false,
}));

vi.mock('./use-branch-name', () => ({
  useBranchName: () => ({
    branchName: branchNameMock.current,
    setBranchName: vi.fn(),
    branchAlreadyExists: branchNameMock.taken,
    branchPrefixPending: branchNameMock.prefixPending,
  }),
}));

const { useWorkspaceConfig } =
  await import('../../api/browser/create-task-modal/use-workspace-config');

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    url: 'https://github.com/acme/repo/pull/7',
    provider: 'github',
    repositoryUrl: 'https://github.com/acme/repo',
    baseRefName: 'main',
    baseRefOid: 'base-oid',
    headRepositoryUrl: 'https://github.com/contributor/repo',
    headRefName: 'fix/thing',
    headRefOid: 'head-oid',
    identifier: '#7',
    title: 'Fork PR',
    description: null,
    status: 'open',
    isDraft: false,
    additions: null,
    deletions: null,
    changedFiles: null,
    commitCount: null,
    mergeableStatus: null,
    mergeStateStatus: null,
    reviewDecision: null,
    createdAt: '2026-05-30T00:00:00.000Z',
    updatedAt: '2026-05-30T00:00:00.000Z',
    author: null,
    labels: [],
    assignees: [],
    checks: [],
    ...overrides,
  };
}

let latestState: WorkspaceConfigState | undefined;
// The resolved default branch; tests clear it to model an unresolvable one.
let defaultBranch: GitBranchRef | undefined;

function Probe({
  initial,
  isUnborn = false,
  hasRepository = true,
  pr = null,
  projectId = 'project-1',
  branchNameUnused,
}: {
  initial: Parameters<typeof useWorkspaceConfig>[0]['initial'];
  isUnborn?: boolean;
  hasRepository?: boolean;
  pr?: Parameters<typeof useWorkspaceConfig>[0]['pr'];
  projectId?: string;
  branchNameUnused?: boolean;
}) {
  latestState = useWorkspaceConfig({
    projectId,
    defaultBranch,
    isUnborn,
    hasRepository,
    currentBranch: 'current-branch',
    repositoryWorkspaceId: 'repo-workspace-1',
    pr,
    taskName: 'Generated task branch',
    linkedIssue: null,
    createBranchAndWorktreeDefault: true,
    branchNameUnused,
    resetKey: projectId,
    initial,
  });
  return null;
}

describe('useWorkspaceConfig branch selection', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    latestState = undefined;
    defaultBranch = { type: 'local', branch: 'main' };
    branchNameMock.current = 'generated-task-branch';
    branchNameMock.prefixPending = false;
    branchNameMock.taken = false;
    workspaceOptionsMock.current = [];
    projectConfigMock.preservePatterns = ['.env'];
    pushOnCreateMock.current = true;
    remotesLoadedMock.current = true;
    repositoryStoreMock.current = {
      baseRemote: { name: 'origin', url: 'https://github.com/acme/repo.git' },
      pushRemote: { name: 'fork', url: 'https://github.com/me/repo.git' },
    };
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    container = dom.window.document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    dom.window.close();
  });

  async function renderProbe(
    initial: Parameters<typeof useWorkspaceConfig>[0]['initial'],
    options: {
      isUnborn?: boolean;
      hasRepository?: boolean;
      pr?: Parameters<typeof useWorkspaceConfig>[0]['pr'];
      projectId?: string;
      branchNameUnused?: boolean;
    } = {}
  ) {
    await act(async () => {
      root.render(React.createElement(Probe, { initial, ...options }));
    });
  }

  it('creates the default worktree locally when the repository has no push remote', async () => {
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);

    expect(latestState?.isValid).toBe(true);
    expect(latestState?.resolvedConfig.git).toEqual({
      kind: 'create-branch',
      branchName: 'generated-task-branch',
      fromBranch: { type: 'local', branch: 'main' },
      pushBranch: false,
    });
    expect(latestState?.setupSteps.map((step) => step.id)).toEqual([
      'create-worktree',
      'copy-artifacts',
    ]);
  });

  it('updates the push default when a remote becomes available and respects the user preference', async () => {
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);
    expect(latestState?.branchSelection.pushBranch).toBe(false);

    const remote = { name: 'origin', url: 'https://github.com/acme/repo.git' };
    repositoryStoreMock.current = { baseRemote: remote, pushRemote: remote };
    await renderProbe(undefined);
    expect(latestState?.branchSelection.pushBranch).toBe(true);
    expect(latestState?.resolvedConfig.git).toMatchObject({ pushBranch: true });
    expect(latestState?.setupSteps.map((step) => step.id)).toContain('push-branch');

    act(() => latestState?.branchSelection.setPushBranch(false));
    expect(latestState?.resolvedConfig.git).toMatchObject({ pushBranch: false });
  });

  it('reports a missing remote for an explicit push and clears it when the user opts out', async () => {
    await renderProbe(undefined);
    act(() => latestState?.branchSelection.setPushBranch(true));
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);

    expect(latestState?.missingPushRemote).toBe(true);
    expect(latestState?.branchSelection.pushBranch).toBe(true);

    act(() => latestState?.branchSelection.setPushBranch(false));
    expect(latestState?.missingPushRemote).toBe(false);
    expect(latestState?.resolvedConfig.git).toMatchObject({ pushBranch: false });
  });

  it('keeps a stored automation push choice when the remote is unavailable', async () => {
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe({ branchSelection: { pushBranch: true } });
    expect(latestState?.resolvedConfig.git).toMatchObject({ pushBranch: true });
    expect(latestState?.missingPushRemote).toBe(true);
    expect(latestState?.isValid).toBe(false);
  });

  it('is invalid while publishing is on without a push remote, for every consumer', async () => {
    await renderProbe(undefined);
    act(() => latestState?.branchSelection.setPushBranch(true));
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);

    expect(latestState?.missingPushRemote).toBe(true);
    expect(latestState?.isValid).toBe(false);

    act(() => latestState?.branchSelection.setPushBranch(false));
    expect(latestState?.isValid).toBe(true);
  });

  it('names a deleted pinned push remote and blocks until publishing is turned off', async () => {
    repositoryStoreMock.current = {
      baseRemote: { name: 'origin', url: 'https://github.com/acme/repo.git' },
      pushRemote: null,
      effectiveGitSettings: {
        pushRemote: { provenance: { kind: 'broken-setting', staleValue: 'fork' } },
      },
    };
    await renderProbe(undefined);

    expect(latestState?.stalePushRemote).toBe('fork');
    expect(latestState?.branchSelection.pushBranch).toBe(true);
    expect(latestState?.branchSelection.hasPushRemote).toBe(true);
    expect(latestState?.missingPushRemote).toBe(true);
    expect(latestState?.isValid).toBe(false);

    act(() => latestState?.branchSelection.setPushBranch(false));
    expect(latestState?.missingPushRemote).toBe(false);
    expect(latestState?.isValid).toBe(true);
  });

  it('waits for the remote list before settling the push default', async () => {
    remotesLoadedMock.current = false;
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);

    expect(latestState?.branchSelection.pushBranch).toBe(true);
    expect(latestState?.remotesLoading).toBe(true);
    expect(latestState?.pushRemotePending).toBe(true);
    expect(latestState?.missingPushRemote).toBe(false);
    expect(latestState?.isValid).toBe(false);

    remotesLoadedMock.current = true;
    const remote = { name: 'origin', url: 'https://github.com/acme/repo.git' };
    repositoryStoreMock.current = { baseRemote: remote, pushRemote: remote };
    await renderProbe(undefined);
    expect(latestState?.branchSelection.pushBranch).toBe(true);
    expect(latestState?.isValid).toBe(true);
  });

  it('keeps the publishing switch available after opting out while remotes load', async () => {
    remotesLoadedMock.current = false;
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);

    act(() => latestState?.branchSelection.setPushBranch(false));

    expect(latestState?.remotesLoading).toBe(true);
    expect(latestState?.pushRemotePending).toBe(false);
    expect(latestState?.branchSelection.pushBranch).toBe(false);
    expect(latestState?.isValid).toBe(true);
  });

  it('does not wait for remotes when auto-push on create is off', async () => {
    pushOnCreateMock.current = false;
    remotesLoadedMock.current = false;
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);

    expect(latestState?.branchSelection.pushBranch).toBe(false);
    expect(latestState?.remotesLoading).toBe(true);
    expect(latestState?.pushRemotePending).toBe(false);
    expect(latestState?.isValid).toBe(true);
  });

  it('reports pending remotes before the source branch resolves', async () => {
    defaultBranch = undefined;
    remotesLoadedMock.current = false;
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);

    expect(latestState?.missingBranch).toBe(true);
    expect(latestState?.pushRemotePending).toBe(true);
    expect(latestState?.isValid).toBe(false);
  });

  it('settles to a local branch once an empty remote list loads', async () => {
    remotesLoadedMock.current = false;
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);
    expect(latestState?.isValid).toBe(false);

    remotesLoadedMock.current = true;
    await renderProbe(undefined);
    expect(latestState?.branchSelection.pushBranch).toBe(false);
    expect(latestState?.missingPushRemote).toBe(false);
    expect(latestState?.isValid).toBe(true);
  });

  it('keeps a choice made before the remote list loads', async () => {
    remotesLoadedMock.current = false;
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined);
    act(() => latestState?.branchSelection.setPushBranch(false));
    // Turning publishing off needs no remote, so Create need not wait for the list.
    expect(latestState?.isValid).toBe(true);

    remotesLoadedMock.current = true;
    const remote = { name: 'origin', url: 'https://github.com/acme/repo.git' };
    repositoryStoreMock.current = { baseRemote: remote, pushRemote: remote };
    await renderProbe(undefined);
    expect(latestState?.branchSelection.pushBranch).toBe(false);
    expect(latestState?.resolvedConfig.git).toMatchObject({ pushBranch: false });
  });

  it('drops a publishing choice when the project changes', async () => {
    await renderProbe(undefined, { projectId: 'project-1' });
    act(() => latestState?.branchSelection.setPushBranch(true));
    expect(latestState?.branchSelection.pushBranchChosen).toBe(true);

    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe(undefined, { projectId: 'project-2' });
    expect(latestState?.branchSelection.pushBranchChosen).toBe(false);
    expect(latestState?.branchSelection.pushBranch).toBe(false);
    expect(latestState?.missingPushRemote).toBe(false);
    expect(latestState?.isValid).toBe(true);
  });

  describe('a new branch from a pull request', () => {
    const prBranch = { presetId: 'pr-new-branch' as const, mode: 'new-worktree' as const };

    it('stays local by default without a push remote', async () => {
      repositoryStoreMock.current = {
        baseRemote: { name: 'origin', url: 'https://github.com/acme/repo.git' },
        pushRemote: null,
      };
      await renderProbe(prBranch, { pr: makePr() });

      expect(latestState?.resolvedConfig.git).toMatchObject({
        kind: 'pr-branch',
        pushBranch: false,
      });
      expect(latestState?.isValid).toBe(true);
    });

    it('is blocked when publishing is chosen without a push remote', async () => {
      repositoryStoreMock.current = {
        baseRemote: { name: 'origin', url: 'https://github.com/acme/repo.git' },
        pushRemote: null,
      };
      await renderProbe(prBranch, { pr: makePr() });
      act(() => latestState?.branchSelection.setPushBranch(true));

      expect(latestState?.missingPushRemote).toBe(true);
      expect(latestState?.isValid).toBe(false);
    });

    it('cannot be submitted while the remote list is loading', async () => {
      remotesLoadedMock.current = false;
      repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
      await renderProbe(prBranch, { pr: makePr() });

      expect(latestState?.presetId).toBe('pr-new-branch');
      expect(latestState?.isValid).toBe(false);

      remotesLoadedMock.current = true;
      const remote = { name: 'origin', url: 'https://github.com/acme/repo.git' };
      repositoryStoreMock.current = { baseRemote: remote, pushRemote: remote };
      await renderProbe(prBranch, { pr: makePr() });
      expect(latestState?.resolvedConfig.git).toMatchObject({ pushBranch: true });
      expect(latestState?.isValid).toBe(true);
    });
  });

  it('uses the current branch when checkout mode is selected without an explicit branch', async () => {
    await renderProbe(undefined);

    act(() => {
      latestState?.branchSelection.setCreateBranchAndWorktree(false);
    });

    expect(latestState?.branchSelection.createBranchAndWorktree).toBe(false);
    expect(latestState?.branchSelection.selectedBranch).toEqual({
      type: 'local',
      branch: 'current-branch',
    });
    expect(latestState?.resolvedConfig.git).toEqual({
      kind: 'use-branch',
      branchName: 'current-branch',
    });
  });

  it('uses the configured default branch when initial checkout mode has no explicit selection', async () => {
    await renderProbe({
      mode: 'new-worktree',
      presetId: 'new-worktree',
      branchSelection: {
        createBranchAndWorktree: false,
      },
    });

    expect(latestState?.branchSelection.createBranchAndWorktree).toBe(false);
    expect(latestState?.branchSelection.selectedBranch).toEqual({
      type: 'local',
      branch: 'main',
    });
    expect(latestState?.resolvedConfig.git).toEqual({
      kind: 'use-branch',
      branchName: 'main',
    });
  });

  it('restores checkout-branch automations as use-branch configs', async () => {
    await renderProbe({
      mode: 'new-worktree',
      presetId: 'new-worktree',
      branchSelection: {
        createBranchAndWorktree: false,
        branchOverride: { type: 'local', branch: 'release/v2' },
      },
    });

    expect(latestState?.branchSelection.createBranchAndWorktree).toBe(false);
    expect(latestState?.resolvedConfig.git).toEqual({
      kind: 'use-branch',
      branchName: 'release/v2',
    });
  });

  it('restores create-branch automations with the stored fromBranch', async () => {
    await renderProbe({
      mode: 'new-worktree',
      presetId: 'new-worktree',
      branchSelection: {
        createBranchAndWorktree: true,
        branchOverride: { type: 'local', branch: 'release/v2' },
        pushBranch: false,
      },
    });

    expect(latestState?.branchSelection.selectedBranch).toEqual({
      type: 'local',
      branch: 'release/v2',
    });
    expect(latestState?.resolvedConfig.git).toEqual({
      kind: 'create-branch',
      branchName: 'generated-task-branch',
      fromBranch: { type: 'local', branch: 'release/v2' },
      pushBranch: false,
    });
  });

  it('defaults unborn repositories to the repository root workspace', async () => {
    await renderProbe(undefined, { isUnborn: true });

    expect(latestState?.mode).toBe('existing');
    expect(latestState?.presetId).toBe('repo-root');
    expect(latestState?.isValid).toBe(true);
    expect(latestState?.resolvedConfig).toEqual({
      version: '2',
      git: { kind: 'none' },
      workspace: { kind: 'repository-instance', workspaceId: 'repo-workspace-1' },
    });
    expect(latestState?.setupSteps).toEqual([]);
  });

  it('starts in use-existing mode with a preselected workspace', async () => {
    workspaceOptionsMock.current = [
      {
        key: 'project-1\0workspace-existing-1',
        workspaceId: 'workspace-existing-1',
        kind: 'worktree',
        path: '/repo/workspace-existing-1',
        branchName: 'existing-branch',
        linesAdded: null,
        linesDeleted: null,
        taskName: null,
        isLive: false,
        linkedTaskCount: 0,
      },
    ];
    await renderProbe({
      mode: 'existing',
      presetId: 'use-existing',
      selectedWorkspaceId: 'workspace-existing-1',
    });

    expect(latestState?.mode).toBe('existing');
    expect(latestState?.presetId).toBe('use-existing');
    expect(latestState?.selectedWorkspaceId).toBe('workspace-existing-1');
    expect(latestState?.isValid).toBe(true);
    expect(latestState?.resolvedConfig).toEqual({
      version: '2',
      git: { kind: 'none' },
      workspace: { kind: 'repository-instance', workspaceId: 'workspace-existing-1' },
    });
  });

  it('previews the compiled plan for a new pushed branch', async () => {
    await renderProbe({ mode: 'new-worktree', presetId: 'new-worktree' });

    expect(latestState?.setupSteps.map((step) => step.id)).toEqual([
      'create-worktree',
      'copy-artifacts',
      'push-branch',
    ]);
    expect(latestState?.setupSteps[0]?.description).toBe(
      'Create a worktree on new branch generated-task-branch based on main'
    );
  });

  it('omits copy-artifacts when resolved preservePatterns are empty', async () => {
    projectConfigMock.preservePatterns = [];
    await renderProbe({ mode: 'new-worktree', presetId: 'new-worktree' });

    expect(latestState?.setupSteps.map((step) => step.id)).toEqual([
      'create-worktree',
      'push-branch',
    ]);
  });

  it('previews the fork PR checkout with the namespaced branch and PR-ref fetch', async () => {
    await renderProbe({ mode: 'new-worktree', presetId: 'checkout-pr' }, { pr: makePr() });

    expect(latestState?.setupSteps.map((step) => step.id)).toEqual([
      'fetch-branch',
      'create-worktree',
      'configure-branch',
      'copy-artifacts',
    ]);
    expect(latestState?.setupSteps[0]?.description).toBe(
      'Fetch refs/pull/7/head from origin into pr/7/fix/thing'
    );
  });

  it('previews a GitLab fork checkout with the MR head ref and branch namespace', async () => {
    await renderProbe(
      { mode: 'new-worktree', presetId: 'checkout-pr' },
      {
        pr: makePr({
          provider: 'gitlab',
          identifier: '!7',
          url: 'https://gitlab.com/group/sub/repo/-/merge_requests/7',
          repositoryUrl: 'https://gitlab.com/group/sub/repo',
          headRepositoryUrl: 'https://gitlab.com/contributor/repo',
        }),
      }
    );
    expect(latestState?.setupSteps[0]?.description).toBe(
      'Fetch refs/merge-requests/7/head from origin into mr/7/fix/thing'
    );
  });

  it('renders an empty preview for a PR checkout when the repository has no remotes', async () => {
    repositoryStoreMock.current = { baseRemote: null, pushRemote: null };
    await renderProbe({ mode: 'new-worktree', presetId: 'checkout-pr' }, { pr: makePr() });

    // PR-sourced plans need a base remote to fetch PR heads from; node-side
    // createTask refuses in the same case, so the preview promises nothing.
    expect(latestState?.setupSteps).toEqual([]);
  });

  it('renders an empty preview when the PR preset has no PR selected yet', async () => {
    await renderProbe({ mode: 'new-worktree', presetId: 'checkout-pr' });

    expect(latestState?.resolvedConfig.git).toEqual({ kind: 'none' });
    expect(latestState?.setupSteps).toEqual([]);
    expect(latestState?.isValid).toBe(false);
  });

  it('renders an empty preview while the branch name is still empty', async () => {
    branchNameMock.current = '';
    await renderProbe({ mode: 'new-worktree', presetId: 'new-worktree' });

    expect(latestState?.setupSteps).toEqual([]);
    expect(latestState?.isValid).toBe(false);
    expect(latestState?.missingBranch).toBe(false);
  });

  it('blocks submission while the branch prefix of the project is still loading', async () => {
    branchNameMock.prefixPending = true;
    await renderProbe({ mode: 'new-worktree', presetId: 'new-worktree' });
    expect(latestState?.isValid).toBe(false);

    branchNameMock.prefixPending = false;
    await renderProbe({ mode: 'new-worktree', presetId: 'new-worktree' });
    expect(latestState?.isValid).toBe(true);
  });

  it('does not wait for the branch prefix when the generated name is unused', async () => {
    branchNameMock.prefixPending = true;
    await renderProbe(
      { mode: 'new-worktree', presetId: 'new-worktree' },
      { branchNameUnused: true }
    );
    expect(latestState?.isValid).toBe(true);
  });

  it('reports a missing branch until one is picked when the default branch is unresolved', async () => {
    // e.g. a dangling remote HEAD while the remote cannot be asked for its HEAD.
    defaultBranch = undefined;
    await renderProbe(undefined);

    expect(latestState?.branchSelection.selectedBranch).toBeUndefined();
    expect(latestState?.missingBranch).toBe(true);
    expect(latestState?.isValid).toBe(false);

    act(() => {
      latestState?.branchSelection.setSelectedBranch({
        type: 'remote',
        branch: 'prod',
        remote: { name: 'origin', url: 'https://github.com/acme/repo.git' },
      });
    });

    expect(latestState?.missingBranch).toBe(false);
    expect(latestState?.isValid).toBe(true);
  });

  it('does not report a missing branch for presets that need none', async () => {
    defaultBranch = undefined;
    await renderProbe({ mode: 'new-worktree', presetId: 'checkout-pr' }, { pr: makePr() });

    expect(latestState?.missingBranch).toBe(false);
    expect(latestState?.isValid).toBe(true);
  });

  it('defaults non-git projects to the repository root workspace', async () => {
    await renderProbe(
      {
        mode: 'new-worktree',
        presetId: 'new-worktree',
      },
      { hasRepository: false }
    );

    expect(latestState?.mode).toBe('existing');
    expect(latestState?.presetId).toBe('repo-root');
    expect(latestState?.isValid).toBe(true);
    expect(latestState?.resolvedConfig.git).toEqual({ kind: 'none' });
  });

  it('reports a taken branch name only while the preset creates a branch', async () => {
    branchNameMock.taken = true;
    await renderProbe(undefined);
    expect(latestState?.branchNameTaken).toBe(true);
    expect(latestState?.isValid).toBe(false);

    act(() => latestState?.branchSelection.setCreateBranchAndWorktree(false));
    expect(latestState?.branchNameTaken).toBe(false);
    expect(latestState?.isValid).toBe(true);
  });

  it.each([
    ['feature/main', false],
    ['origin/main', true],
    ['main', true],
  ])('checking out main with a worktree on %s: in use is %j', async (branchName, inUse) => {
    repositoryStoreMock.current = {
      ...repositoryStoreMock.current!,
      remotes: [{ name: 'origin' }],
    };
    workspaceOptionsMock.current = [{ kind: 'worktree', workspaceId: 'ws-1', branchName }];
    await renderProbe({ branchSelection: { createBranchAndWorktree: false } });

    expect(latestState?.branchConflict !== null).toBe(inUse);
    expect(latestState?.isValid).toBe(!inUse);
  });
});
