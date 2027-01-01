import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import type { WorkspaceConfig } from '@core/primitives/workspaces/api';
import { tasks } from '@core/services/app-db/node/schema';
import { getDeletePreflight } from './getDeletePreflight';

/**
 * Informed confirmation reads the mirror: dirty state, changed lines,
 * unpushed commits, and the observation stamp come from the synced registry
 * columns — no git or host round-trip happens for them during preflight.
 */
describe('getDeletePreflight', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => {
    fixture.close();
  });

  const mainBranch = { type: 'local' as const, branch: 'main' };

  const worktreeConfig: WorkspaceConfig = {
    version: '2',
    git: {
      kind: 'create-branch',
      branchName: 'feature/example',
      fromBranch: { type: 'local', branch: 'main' },
    },
    workspace: { kind: 'new-worktree' },
  };

  async function seedTask(input?: {
    observedGit?: NonNullable<typeof workspaces.$inferInsert.observedGit>;
    observedAt?: number;
    config?: WorkspaceConfig;
  }): Promise<void> {
    fixture.sqlite.prepare(`INSERT INTO projects (id, name) VALUES ('project-1', 'Project')`).run();
    await fixture.db.insert(workspaces).values({
      id: 'workspace-1',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/repo/.worktrees/example',
      config: input?.config ?? worktreeConfig,
      observedGit: input?.observedGit ?? null,
      observedAt: input?.observedAt ?? null,
    });
    await fixture.db.insert(tasks).values({
      id: 'task-1',
      projectId: 'project-1',
      name: 'Task',
      status: 'in_progress',
      workspaceId: 'workspace-1',
    });
  }

  it('reports mirror-derived stakes without touching git or the host', async () => {
    await seedTask({
      observedGit: {
        version: '2',
        branch: 'feature/example',
        dirty: true,
        diffStats: { added: 12, deleted: 3 },
        ahead: 2,
        behind: 0,
        locked: false,
        prunable: false,
        headOid: null,
        upstream: null,
        prBreadcrumb: null,
      },
      observedAt: 1_700_000_000_000,
    });

    const result = await getDeletePreflight(
      fixture.db,
      { requireAttached: () => ({ success: true, data: {} as never }) },
      ['task-1']
    );

    expect(result.tasks).toEqual([
      {
        taskId: 'task-1',
        hasWorktree: true,
        hasUncommittedChanges: true,
        hasDeletableBranch: true,
        changedLines: { added: 12, deleted: 3 },
        unpushedCommits: 2,
        observedAt: 1_700_000_000_000,
        hostReachable: true,
      },
    ]);
  });

  it('reports unknown changes for a workspace without observations and surfaces unavailable attachment', async () => {
    await seedTask();

    const result = await getDeletePreflight(
      fixture.db,
      {
        requireAttached: () => ({
          success: false,
          error: {
            type: 'attachment-unavailable',
            host: {} as never,
            phase: 'waiting',
          },
        }),
      },
      ['task-1']
    );

    expect(result.tasks[0]).toMatchObject({
      hasWorktree: true,
      hasUncommittedChanges: null,
      changedLines: null,
      unpushedCommits: null,
      observedAt: null,
      hostReachable: false,
    });
  });

  const attachedHost = (countBranchOnlyCommits: Mock) => ({
    requireAttached: () => ({
      success: true as const,
      data: { workspaceRegistry: { countBranchOnlyCommits } } as never,
    }),
  });

  it('asks the host once about every branch that would be deleted', async () => {
    await seedTask();
    await fixture.db.insert(workspaces).values({
      id: 'workspace-2',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/repo/.worktrees/other',
      config: {
        ...worktreeConfig,
        git: { kind: 'create-branch', branchName: 'feature/other', fromBranch: mainBranch },
      },
    });
    await fixture.db.insert(tasks).values({
      id: 'task-2',
      projectId: 'project-1',
      name: 'Other',
      status: 'in_progress',
      workspaceId: 'workspace-2',
    });
    const count = vi.fn().mockResolvedValue({ commits: 3, workspaceIds: ['workspace-2'] });

    const result = await getDeletePreflight(fixture.db, attachedHost(count), ['task-1', 'task-2']);

    expect(count).toHaveBeenCalledTimes(1);
    expect(count.mock.calls[0]![0]).toEqual({
      workspaces: [
        { workspaceId: 'workspace-1', branch: 'feature/example' },
        { workspaceId: 'workspace-2', branch: 'feature/other' },
      ],
    });
    expect(result.branchLoss).toEqual({ commits: 3, taskIds: ['task-2'] });
  });

  it.each<[string, Mock]>([
    ['the host cannot tell', vi.fn().mockResolvedValue(null)],
    ['the host does not support the call', vi.fn().mockRejectedValue(new Error('unsupported'))],
  ])('reports the branch loss as unknown when %s', async (_name, count) => {
    await seedTask();

    const result = await getDeletePreflight(fixture.db, attachedHost(count), ['task-1']);

    expect(result.branchLoss).toBeNull();
    expect(result.tasks[0]).toMatchObject({ hasDeletableBranch: true });
  });

  // Deleting a task must never offer to delete a branch the task did not create: a checked-out
  // existing branch, or a "new" branch that is the source branch itself. e26cf9f7f4, delete
  // half: guarded by the second case; its branch-rename half has no counterpart today.
  it.each<{ name: string; git: WorkspaceConfig['git'] }>([
    {
      name: 'an existing branch checked out in the worktree',
      git: { kind: 'use-branch', branchName: 'main' },
    },
    {
      name: 'a create-branch config whose branch is its own source branch',
      git: {
        kind: 'create-branch',
        branchName: 'main',
        fromBranch: { type: 'local', branch: 'main' },
      },
    },
  ])('does not offer to delete $name', async ({ git }) => {
    await seedTask({ config: { ...worktreeConfig, git } });

    const result = await getDeletePreflight(
      fixture.db,
      { requireAttached: () => ({ success: true, data: {} as never }) },
      ['task-1']
    );

    expect(result.tasks[0]).toMatchObject({ hasWorktree: true, hasDeletableBranch: false });
  });

  it('returns the no-worktree shape for unknown tasks', async () => {
    const result = await getDeletePreflight(
      fixture.db,
      { requireAttached: () => ({ success: true, data: {} as never }) },
      ['missing']
    );

    expect(result.tasks).toEqual([
      {
        taskId: 'missing',
        hasWorktree: false,
        hasUncommittedChanges: false,
        hasDeletableBranch: false,
        hostReachable: true,
      },
    ]);
  });
});
