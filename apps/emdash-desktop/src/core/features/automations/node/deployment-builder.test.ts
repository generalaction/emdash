import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { hostFileRef } from '@emdash/core/primitives/path/api';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Automation } from '@core/primitives/automations/api';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { buildAutomationDeployment } from './deployment-builder';
const mocks = vi.hoisted(() => ({
  getProjectById: vi.fn(),
  getRepoFacts: vi.fn(),
  resolveProjectWorkspace: vi.fn(),
  select: vi.fn(),
  rows: [] as unknown[][],
  resolveWorktreePool: vi.fn(),
}));
const dependencies = {
  db: { select: mocks.select } as never,
  getProjectById: mocks.getProjectById,
  getRepoFacts: mocks.getRepoFacts,
  resolveProjectWorkspace: mocks.resolveProjectWorkspace,
  resolveWorktreePool: mocks.resolveWorktreePool,
};
const repositoryRef = hostFileRef(LOCAL_HOST_REF, hostPathFromNative('/repo'));
function automationFixture(): Automation {
  return {
    id: 'automation-1',
    projectId: 'project-1',
    name: 'Review changes',
    enabled: true,
    revision: 1,
    createdAt: 10,
    updatedAt: 20,
    triggerConfig: { expr: '0 9 * * 1', tz: 'America/Los_Angeles' },
    conversationConfig: {
      prompt: 'Review the latest changes',
      provider: 'claude',
      options: { model: 'sonnet' },
      autoApprove: false,
      type: 'acp',
    },
    taskConfig: {
      version: '1',
      taskConfig: { version: '1', name: 'Review changes' },
      workspaceConfig: {
        version: '2',
        git: {
          kind: 'create-branch',
          branchName: 'replaced-per-run',
          fromBranch: { type: 'local', branch: 'main' },
          pushBranch: true,
        },
        workspace: { kind: 'new-worktree' },
      },
    },
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows = [];
  mocks.select.mockImplementation(() => ({
    from: () => ({
      where: () => ({
        limit: async () => mocks.rows.shift() ?? [],
      }),
    }),
  }));
  mocks.getProjectById.mockResolvedValue({
    id: 'project-1',
    type: 'local',
    path: '/repo',
    repositoryWorkspaceId: 'repository-workspace',
  });
  mocks.getRepoFacts.mockResolvedValue({
    remotes: [
      { name: 'origin', host: 'github.com', headBranch: 'main', branches: ['main'] },
      { name: 'fork', host: 'github.com', headBranch: null, branches: [] },
    ],
    localBranches: ['main'],
  });
  mocks.resolveWorktreePool.mockResolvedValue({
    success: true,
    data: '/worktrees/repo-12345678',
  });
  mocks.resolveProjectWorkspace.mockResolvedValue({
    success: false,
    error: { message: 'The selected workspace is no longer registered.' },
  });
});
describe('buildAutomationDeployment', () => {
  it('captures worktree, project, schedule, and ACP session settings', async () => {
    mocks.rows.push([
      {
        base: JSON.stringify({ baseRemote: 'origin', pushRemote: 'fork' }),
      },
    ]);
    await expect(buildAutomationDeployment(dependencies, automationFixture())).resolves.toEqual({
      success: true,
      data: {
        automationId: 'automation-1',
        enabled: true,
        name: 'Review changes',
        revision: 1,
        schedule: { expr: '0 9 * * 1', tz: 'America/Los_Angeles' },
        agent: {
          type: 'acp',
          title: 'Review changes',
          start: {
            providerId: 'claude',
            initialQueue: [{ text: 'Review the latest changes' }],
            options: {
              model: 'sonnet',
            },
          },
        },
        workspace: {
          kind: 'worktree',
          repository: repositoryRef,
          worktreePoolPath: hostPathFromNative('/worktrees/repo-12345678'),
          baseRemote: 'origin',
          preservePatterns: [],
          git: {
            kind: 'create-branch',
            fromBranch: { type: 'local', branch: 'main' },
            pushRemote: 'fork',
          },
        },
      },
    });
  });
  it('includes provider-native options in the ACP deployment', async () => {
    const automation = automationFixture();
    automation.conversationConfig!.options = { reasoning_effort: 'xhigh', fast: false };
    expect(await buildAutomationDeployment(dependencies, automation)).toMatchObject({
      success: true,
      data: {
        agent: {
          type: 'acp',
          start: { options: { reasoning_effort: 'xhigh', fast: false } },
        },
      },
    });
  });
  it('builds remote deployments with the project runtime host', async () => {
    const remote = hostRef('remote', 'ssh-1');
    mocks.getProjectById.mockResolvedValue({
      id: 'project-1',
      type: 'ssh',
      path: '/repo',
      connectionId: 'ssh-1',
    });
    await expect(buildAutomationDeployment(dependencies, automationFixture())).resolves.toEqual({
      success: true,
      data: {
        automationId: 'automation-1',
        enabled: true,
        name: 'Review changes',
        revision: 1,
        schedule: { expr: '0 9 * * 1', tz: 'America/Los_Angeles' },
        agent: {
          type: 'acp',
          title: 'Review changes',
          start: {
            providerId: 'claude',
            initialQueue: [{ text: 'Review the latest changes' }],
            options: {
              model: 'sonnet',
            },
          },
        },
        workspace: {
          kind: 'worktree',
          repository: hostFileRef(remote, hostPathFromNative('/repo')),
          worktreePoolPath: hostPathFromNative('/worktrees/repo-12345678'),
          baseRemote: 'origin',
          preservePatterns: [],
          git: {
            kind: 'create-branch',
            fromBranch: { type: 'local', branch: 'main' },
            pushRemote: 'origin',
          },
        },
      },
    });
  });
  it('degrades a stale stored baseRemote to the inferred remote', async () => {
    mocks.rows.push([
      {
        base: JSON.stringify({ baseRemote: 'gone' }),
      },
    ]);
    const result = await buildAutomationDeployment(dependencies, automationFixture());
    expect(result).toMatchObject({
      success: true,
      data: { workspace: { baseRemote: 'origin' } },
    });
  });
  it('invalid shareable JSON keeps stored git settings', async () => {
    mocks.rows.push([
      { base: JSON.stringify({ baseRemote: 'fork' }), shareable: 'left over from an old version' },
    ]);
    const result = await buildAutomationDeployment(dependencies, automationFixture());
    expect(result).toMatchObject({
      success: true,
      data: { workspace: { baseRemote: 'fork' } },
    });
  });
  it('worktree pool failure keeps its message', async () => {
    mocks.resolveWorktreePool.mockResolvedValue({
      success: false,
      error: { message: 'The worktree directory is not writable.' },
    });
    const result = await buildAutomationDeployment(dependencies, automationFixture());
    expect(result).toEqual({
      success: false,
      error: { type: 'runtime-unavailable', message: 'The worktree directory is not writable.' },
    });
  });
  it('refuses worktree automations when the repository has no remotes', async () => {
    mocks.getRepoFacts.mockResolvedValue({ remotes: [], localBranches: ['main'] });
    const result = await buildAutomationDeployment(dependencies, automationFixture());
    expect(result).toMatchObject({
      success: false,
      error: { type: 'workspace-not-supported' },
    });
  });
  it('refuses publishing when a pinned push remote has been deleted', async () => {
    mocks.rows.push([
      {
        base: JSON.stringify({ baseRemote: 'origin', pushRemote: 'fork' }),
      },
    ]);
    mocks.getRepoFacts.mockResolvedValue({
      remotes: [{ name: 'origin', host: 'github.com', headBranch: 'main', branches: ['main'] }],
      localBranches: ['main'],
    });

    await expect(
      buildAutomationDeployment(dependencies, automationFixture())
    ).resolves.toMatchObject({
      success: false,
      error: {
        type: 'workspace-not-supported',
        message: 'Pinned push remote "fork" no longer exists.',
      },
    });
    expect(mocks.resolveWorktreePool).not.toHaveBeenCalled();
  });
  it('allows a stale pinned push remote when publishing is off', async () => {
    mocks.rows.push([
      {
        base: JSON.stringify({ baseRemote: 'origin', pushRemote: 'fork' }),
      },
    ]);
    mocks.getRepoFacts.mockResolvedValue({
      remotes: [{ name: 'origin', host: 'github.com', headBranch: 'main', branches: ['main'] }],
      localBranches: ['main'],
    });
    const automation = automationFixture();
    const git = automation.taskConfig!.workspaceConfig.git;
    if (git.kind !== 'create-branch') throw new Error('fixture git kind changed');
    git.pushBranch = false;

    await expect(buildAutomationDeployment(dependencies, automation)).resolves.toMatchObject({
      success: true,
      data: { workspace: { baseRemote: 'origin' } },
    });
    expect(mocks.resolveWorktreePool).toHaveBeenCalled();
  });
  it('runs a reused workspace in its directory on the project host', async () => {
    const remote = hostRef('remote', 'ssh-1');
    const automation = automationFixture();
    automation.taskConfig!.workspaceConfig.workspace = {
      kind: 'repository-instance',
      workspaceId: 'workspace-1',
    };
    mocks.getProjectById.mockResolvedValue({
      id: 'project-1',
      type: 'ssh',
      path: '/repo',
      connectionId: 'ssh-1',
      repositoryWorkspaceId: 'repository-workspace',
    });
    mocks.resolveProjectWorkspace.mockResolvedValue({
      success: true,
      data: { path: '/repo/worktree' },
    });
    const result = await buildAutomationDeployment(dependencies, automation);
    expect(result).toMatchObject({
      success: true,
      data: {
        workspace: {
          kind: 'directory',
          path: hostFileRef(remote, hostPathFromNative('/repo/worktree')),
        },
      },
    });
    expect(mocks.resolveProjectWorkspace).toHaveBeenCalledWith(
      { id: 'project-1', repositoryWorkspaceId: 'repository-workspace', host: remote },
      'workspace-1'
    );
    expect(mocks.resolveWorktreePool).not.toHaveBeenCalled();
  });
  it("refuses a reused workspace that is not the project's, saying why", async () => {
    const automation = automationFixture();
    automation.taskConfig!.workspaceConfig.workspace = {
      kind: 'repository-instance',
      workspaceId: 'workspace-1',
    };
    expect(await buildAutomationDeployment(dependencies, automation)).toEqual({
      success: false,
      error: {
        type: 'workspace-not-found',
        workspaceId: 'workspace-1',
        message: 'The selected workspace is no longer registered.',
      },
    });
  });
  it('runs in the project directory when its repository workspace is not registered', async () => {
    const automation = automationFixture();
    automation.taskConfig!.workspaceConfig.workspace = {
      kind: 'repository-instance',
      workspaceId: 'repository-workspace',
    };
    expect(await buildAutomationDeployment(dependencies, automation)).toMatchObject({
      success: true,
      data: { workspace: { kind: 'directory', path: repositoryRef } },
    });
  });
});
