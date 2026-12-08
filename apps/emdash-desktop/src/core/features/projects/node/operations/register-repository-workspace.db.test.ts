import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import { ok } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { createRepositoryTestHost } from '@tooling/utils/repository-host';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import { projects, projectSettings } from '@core/services/app-db/node/schema';
import {
  createProject,
  inspectProjectPath,
  type CreateProjectDependencies,
} from './create-project';
import { createPickedFolderGit } from './picked-folder-git';
import { registerRepositoryWorkspace } from './register-repository-workspace';

function hostRecord(id: string, path: string): WorkspaceRecord {
  return {
    id,
    kind: 'repository',
    path,
    parentId: null,
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastObservedAt: 1,
    config: null,
    runtime: null,
  };
}

describe('registerRepositoryWorkspace', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => fixture.close());

  it('inspects the selected checkout and registers only the chosen folder', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'pick-project-')));
    const root = join(dir, 'repo');
    const host = createRepositoryTestHost();
    const pickedFolderGit = vi.fn(
      createPickedFolderGit(() => 'git', { getProxy: () => undefined })
    );
    const client = {
      ...host.client,
      workspaceRegistry: {
        createWorkspace: async (input: { workspaceId: string; path: string }) =>
          ok(hostRecord(input.workspaceId, input.path)),
      },
    };
    const deps = {
      db: fixture.db,
      pickedFolderGit,
      runtimes: { client: async () => ok(client) },
    } as unknown as CreateProjectDependencies;
    const inspect = (path: string) =>
      inspectProjectPath(deps, { type: 'local', path, includeTrackedFiles: true });
    const create = (path: string, name: string, initGitRepository: boolean) =>
      createProject(deps, { type: 'local', path, name, initGitRepository });
    try {
      await mkdir(root);
      const run = (...args: string[]) =>
        execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
      run('init', '-b', 'main');
      for (const leaf of ['tracked', 'ignored', 'untracked', 'nested'])
        await mkdir(join(root, leaf));
      await writeFile(join(root, '.gitignore'), 'ignored/\n');
      await writeFile(join(root, 'tracked', 'file'), 'tracked');
      run('add', '.gitignore', 'tracked/file');
      run('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture');
      run('-C', 'nested', 'init');
      const linked = join(dir, 'linked');
      run('worktree', 'add', '--detach', linked);
      for (const path of [linked, root, join(root, 'nested')]) {
        expect(await inspect(path)).toEqual({
          isDirectory: true,
          isGitRepo: true,
          existingProject: undefined,
        });
      }
      expect(await inspect(dir)).toMatchObject({ isDirectory: true, isGitRepo: false });
      expect(pickedFolderGit).not.toHaveBeenCalled();
      const parent = await create(root, 'Parent', false);
      expect(parent.success).toBe(true);
      if (!parent.success) throw new Error('test setup: parent was not registered');
      for (const leaf of ['tracked', 'untracked', 'ignored']) {
        expect(await inspect(join(root, leaf))).toMatchObject({
          existingProject: undefined,
          enclosingRepository: {
            path: root,
            hasTrackedFiles: leaf === 'tracked',
            project: { id: parent.data.id, name: 'Parent' },
          },
        });
      }
      expect(pickedFolderGit).toHaveBeenCalledTimes(3);
      const sub = join(root, 'untracked');
      expect(await inspectProjectPath(deps, { type: 'local', path: sub })).toMatchObject({
        enclosingRepository: { path: root, hasTrackedFiles: null },
      });
      expect(pickedFolderGit).toHaveBeenCalledTimes(3);
      pickedFolderGit.mockRejectedValueOnce(new Error('git: command not found'));
      expect(await inspect(sub)).toMatchObject({
        isDirectory: true,
        isGitRepo: true,
        enclosingRepository: { path: root, hasTrackedFiles: null, project: { id: parent.data.id } },
      });
      expect(pickedFolderGit).toHaveBeenCalledTimes(4);
      expect(await create(sub, 'Stale selection', false)).toMatchObject({
        success: false,
        error: { type: 'invalid-directory' },
      });
      const register = vi.spyOn(client.workspaceRegistry, 'createWorkspace');
      pickedFolderGit.mockRejectedValueOnce(new Error('fatal: permission denied'));
      expect(await create(sub, 'Own project', true)).toMatchObject({
        success: false,
        error: { type: 'init-failed', message: 'fatal: permission denied' },
      });
      expect(register).not.toHaveBeenCalled();
      expect(await create(sub, 'Own project', true)).toMatchObject({
        success: true,
        data: { name: 'Own project', path: sub },
      });
      expect(await inspect(sub)).toMatchObject({
        existingProject: { path: sub, name: 'Own project' },
      });
      expect((await inspect(sub)).enclosingRepository).toBeUndefined();
    } finally {
      await host.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('atomically claims the Host record and inserts the Project with its canonical id', () => {
    const result = registerRepositoryWorkspace(fixture.db, {
      project: { id: 'project-1', name: 'Project', baseRef: 'main' },
      host: LOCAL_HOST_REF,
      record: hostRecord('canonical-repo', '/repo'),
    });

    expect(result).toMatchObject({
      success: true,
      data: { id: 'project-1', repositoryWorkspaceId: 'canonical-repo' },
    });
    expect(createWorkspaceRegistry(fixture.db).getLive('canonical-repo')).toMatchObject({
      kind: 'repository',
      path: '/repo',
      location: 'local',
    });
  });

  it('claims a remote canonical record under the selected Host identity', () => {
    fixture.sqlite
      .prepare(
        `INSERT INTO ssh_connections (id, name, host, username) VALUES ('ssh-1', 'box', 'box', 'dev')`
      )
      .run();
    const result = registerRepositoryWorkspace(fixture.db, {
      project: { id: 'project-remote', name: 'Remote', baseRef: null },
      host: hostRef('remote', 'ssh-1'),
      record: hostRecord('remote-repo', '/srv/repo'),
    });

    expect(result.success).toBe(true);
    expect(createWorkspaceRegistry(fixture.db).getLive('remote-repo')).toMatchObject({
      location: 'remote',
      sshConnectionId: 'ssh-1',
    });
  });

  it('commits initial account preferences for all providers with the project', () => {
    const initialIntegrationAccounts = {
      github: { kind: 'account' as const, accountId: 'selected-work' },
      linear: { kind: 'account' as const, accountId: 'workspace' },
      jira: { kind: 'none' as const },
    };
    const result = registerRepositoryWorkspace(fixture.db, {
      project: { id: 'project-accounts', name: 'Accounts', baseRef: 'main' },
      host: LOCAL_HOST_REF,
      record: hostRecord('accounts-repo', '/accounts'),
      initialIntegrationAccounts,
    });
    expect(result.success).toBe(true);
    const stored = fixture.db
      .select()
      .from(projectSettings)
      .where(eq(projectSettings.projectId, 'project-accounts'))
      .get();
    expect(JSON.parse(stored!.baseProjectSettingsJson)).toEqual({
      integrationAccounts: initialIntegrationAccounts,
    });
  });

  it('rolls back registration when initial account persistence fails and permits retry', () => {
    fixture.sqlite.exec(`CREATE TRIGGER reject_initial_accounts BEFORE INSERT ON project_settings
      BEGIN SELECT RAISE(ABORT, 'account settings unavailable'); END;`);
    const input = {
      project: { id: 'project-accounts', name: 'Accounts', baseRef: 'main' },
      host: LOCAL_HOST_REF,
      record: hostRecord('accounts-repo', '/accounts'),
      initialIntegrationAccounts: {
        github: { kind: 'account' as const, accountId: 'selected-work' },
      },
    };
    expect(() => registerRepositoryWorkspace(fixture.db, input)).toThrow();
    expect(fixture.db.select().from(projects).all()).toEqual([]);
    expect(fixture.db.select().from(projectSettings).all()).toEqual([]);
    expect(createWorkspaceRegistry(fixture.db).getLive('accounts-repo')).toBeUndefined();

    fixture.sqlite.exec('DROP TRIGGER reject_initial_accounts');
    expect(registerRepositoryWorkspace(fixture.db, input).success).toBe(true);
  });

  it('refuses a competing desktop id at the canonical Host path without inserting a Project', () => {
    createWorkspaceRegistry(fixture.db).recordCreationIntent({
      id: 'desktop-legacy',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/repo',
    });

    const result = registerRepositoryWorkspace(fixture.db, {
      project: { id: 'project-1', name: 'Project', baseRef: null },
      host: LOCAL_HOST_REF,
      record: hostRecord('host-canonical', '/repo'),
    });

    expect(result).toMatchObject({
      success: false,
      error: {
        type: 'workspace-identity-conflict',
        incomingId: 'host-canonical',
        conflictingId: 'desktop-legacy',
      },
    });
    expect(fixture.db.select().from(projects).all()).toEqual([]);
  });

  it('refuses to bind two live Projects to one canonical Repository', () => {
    const first = registerRepositoryWorkspace(fixture.db, {
      project: { id: 'project-1', name: 'One', baseRef: null },
      host: LOCAL_HOST_REF,
      record: hostRecord('canonical-repo', '/repo'),
    });
    expect(first.success).toBe(true);

    const second = registerRepositoryWorkspace(fixture.db, {
      project: { id: 'project-2', name: 'Two', baseRef: null },
      host: LOCAL_HOST_REF,
      record: hostRecord('canonical-repo', '/repo'),
    });
    expect(second).toEqual({
      success: false,
      error: {
        type: 'project-already-linked',
        projectId: 'project-1',
        workspaceId: 'canonical-repo',
      },
    });
  });

  it('reuses the canonical Repository after the previous Project is detached', () => {
    expect(
      registerRepositoryWorkspace(fixture.db, {
        project: { id: 'project-old', name: 'Old', baseRef: null },
        host: LOCAL_HOST_REF,
        record: hostRecord('canonical-repo', '/repo'),
      }).success
    ).toBe(true);
    fixture.db
      .update(projects)
      .set({ deletedAt: '2026-01-02T00:00:00.000Z' })
      .where(eq(projects.id, 'project-old'))
      .run();

    const recreated = registerRepositoryWorkspace(fixture.db, {
      project: { id: 'project-new', name: 'New', baseRef: null },
      host: LOCAL_HOST_REF,
      record: hostRecord('canonical-repo', '/repo'),
    });

    expect(recreated).toMatchObject({
      success: true,
      data: { id: 'project-new', repositoryWorkspaceId: 'canonical-repo' },
    });
    expect(createWorkspaceRegistry(fixture.db).getLive('canonical-repo')).toMatchObject({
      id: 'canonical-repo',
      path: '/repo',
    });
  });
});
