import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { hostFileRef } from '@emdash/core/primitives/path/api';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAutomationDeployment } from '@core/features/automations/node/deployment-builder';
import { getProjectById } from '@core/features/projects/node/operations/getProjects';
import { projectWorkspaceOption } from '@core/features/tasks/api/browser/create-task-modal/project-workspace-options';
import { resolveProjectWorkspaceTarget } from '@core/features/workspaces/api/node/project-workspace-target';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import { listProjectWorkspaces } from '@core/features/workspaces/node/operations/list-project-workspaces';
import type { Automation } from '@core/primitives/automations/api';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { projects, sshConnections, tasks } from '@core/services/app-db/node/schema';

// Every workspace "Reuse an existing workspace" lists for a project, as the picker
// lists it, either deploys in that workspace's directory or is not offered: the
// automation deployment as main wires it (services.ts), over a real database.

type Fixture = Awaited<ReturnType<typeof openFixture>>;

function seed(fixture: Fixture) {
  const registry = createWorkspaceRegistry(fixture.db);
  const local = { type: 'local', location: 'local' } as const;
  const remote = { type: 'project-ssh', location: 'remote', sshConnectionId: 'ssh-1' } as const;
  fixture.db
    .insert(sshConnections)
    .values({ id: 'ssh-1', name: 'Box', host: 'box.example', username: 'me' })
    .run();
  for (const [id, values] of [
    ['repo-1', { ...local, kind: 'repository', path: '/repo' }],
    ['live-wt', { ...local, kind: 'worktree', parentId: 'repo-1', path: '/wt/live' }],
    ['archived-wt', { ...local, kind: 'worktree', parentId: 'repo-1', path: '/wt/archived' }],
    // Its task was deleted with "Delete worktree" off.
    ['unlinked-wt', { ...local, kind: 'worktree', parentId: 'repo-1', path: '/wt/unlinked' }],
    // `git worktree add` outside Emdash, adopted by the registry sync.
    ['adopted-wt', { ...local, kind: 'worktree', parentId: 'repo-1', path: '/elsewhere/adopted' }],
    ['repo-2', { ...remote, kind: 'repository', path: '/srv/repo' }],
    ['remote-wt', { ...remote, kind: 'worktree', parentId: 'repo-2', path: '/srv/wt/remote' }],
    ['repo-3', { ...local, kind: 'repository', path: '/other' }],
    ['other-wt', { ...local, kind: 'worktree', parentId: 'repo-3', path: '/wt/other' }],
  ] as const) {
    registry.adopt({ id, ...values });
  }
  fixture.db
    .insert(projects)
    .values([
      { id: 'project-1', name: 'Local', repositoryWorkspaceId: 'repo-1' },
      { id: 'project-2', name: 'Remote', repositoryWorkspaceId: 'repo-2' },
      { id: 'project-3', name: 'Other', repositoryWorkspaceId: 'repo-3' },
    ])
    .run();
  fixture.db
    .insert(tasks)
    .values([
      { id: 'live', projectId: 'project-1', name: 'Live', status: 'todo', workspaceId: 'live-wt' },
      {
        id: 'archived',
        projectId: 'project-1',
        name: 'Archived',
        status: 'todo',
        workspaceId: 'archived-wt',
        archivedAt: '2026-12-01T00:00:00.000Z',
      },
    ])
    .run();
}

function reusing(projectId: string, workspaceId: string): Automation {
  return {
    id: 'automation-1',
    projectId,
    name: 'Nightly',
    enabled: true,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    triggerConfig: { expr: '0 9 * * *', tz: 'UTC' },
    conversationConfig: { prompt: 'Run', provider: 'claude', autoApprove: false, type: 'pty' },
    taskConfig: {
      version: '1',
      taskConfig: { version: '1', name: 'Nightly' },
      workspaceConfig: {
        version: '2',
        git: { kind: 'none' },
        workspace: { kind: 'repository-instance', workspaceId },
      },
    },
  };
}

describe('automations reusing a workspace the picker lists', () => {
  let fixture: Fixture;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    seed(fixture);
  });

  afterEach(() => {
    fixture.close();
  });

  const deploy = (projectId: string, workspaceId: string) =>
    buildAutomationDeployment(
      {
        db: fixture.db,
        getProjectById: (id) => getProjectById(fixture.db, id),
        getRepoFacts: async () => null,
        resolveProjectWorkspace: (project, id) =>
          resolveProjectWorkspaceTarget(fixture.db, project, id),
        resolveWorktreePool: async () => ({ success: true, data: '/pool' }),
      },
      reusing(projectId, workspaceId)
    );
  const pickerOptions = async (projectId: string) =>
    (
      await listProjectWorkspaces(
        {
          db: fixture.db,
          runtimes: {} as never,
          taskSessions: { getTask: () => undefined } as never,
        },
        projectId
      )
    ).rows.map(projectWorkspaceOption);

  it.each([
    [
      'project-1',
      LOCAL_HOST_REF,
      ['repo-1', 'live-wt', 'archived-wt', 'unlinked-wt', 'adopted-wt'],
    ],
    ['project-2', hostRef('remote', 'ssh-1'), ['repo-2', 'remote-wt']],
  ] as const)(
    'deploys every workspace the picker offers for %s in that workspace',
    async (projectId, host, expected) => {
      const options = await pickerOptions(projectId);
      const byId = (left: string | null, right: string | null) =>
        (left ?? '').localeCompare(right ?? '');
      expect(options.map((option) => option.workspaceId).sort(byId)).toEqual(
        [...expected].sort(byId)
      );

      for (const option of options) {
        expect(option.disabledReason).toBeUndefined();
        const result = await deploy(projectId, option.workspaceId!);
        expect({ workspaceId: option.workspaceId, result }).toEqual({
          workspaceId: option.workspaceId,
          result: expect.objectContaining({
            success: true,
            data: expect.objectContaining({
              workspace: {
                kind: 'directory',
                path: hostFileRef(host, hostPathFromNative(option.path)),
              },
            }),
          }),
        });
      }
    }
  );

  it('does not offer, and refuses, a worktree of another project', async () => {
    const options = await pickerOptions('project-1');
    expect(options.map((option) => option.workspaceId)).not.toContain('other-wt');

    expect(await deploy('project-1', 'other-wt')).toEqual({
      success: false,
      error: {
        type: 'workspace-not-found',
        workspaceId: 'other-wt',
        message: 'The selected workspace does not belong to this project.',
      },
    });
  });

  it('refuses a worktree that is no longer registered', async () => {
    createWorkspaceRegistry(fixture.db).untrack(['adopted-wt'], '2026-12-03T00:00:00.000Z');

    expect((await pickerOptions('project-1')).map((option) => option.workspaceId)).not.toContain(
      'adopted-wt'
    );
    expect(await deploy('project-1', 'adopted-wt')).toMatchObject({
      success: false,
      error: { type: 'workspace-not-found', workspaceId: 'adopted-wt' },
    });
  });
});
