import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { gitContract } from '@emdash/core/runtimes/git/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- initializes a real folder through real Git and registry runtimes over test Wire connections, as a host serves them
import { createGitController, GitRuntime } from '@emdash/core/runtimes/git/node';
import { workspaceRegistryContract } from '@emdash/core/runtimes/workspace-registry/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import {
  createWorkspaceRegistryController,
  workspaceRegistryStore,
  WorkspaceRegistryRuntime,
} from '@emdash/core/runtimes/workspace-registry/node';
import { LocalAttachmentStore } from '@emdash/core/services/attachments/node';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { ok } from '@emdash/shared';
import { createTestWire } from '@emdash/wire/testing';
import { openFixture } from '@tooling/utils/db';
import { workspaceRecord } from '@tooling/utils/workspace-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import { createWorktreeThroughRegistry } from '@core/features/workspaces/api/node/registry-verbs';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { projects } from '@core/services/app-db/node/schema';
import { initializeRepository } from './initialize-repository';
import { registerRepositoryWorkspace } from './register-repository-workspace';

describe('initializeRepository', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => fixture.close());

  it('rebinds the Project when the Host returns another canonical Repository id', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'desktop-repository',
      type: 'local',
      kind: 'directory',
      location: 'local',
      path: '/repo',
    });
    fixture.db
      .insert(projects)
      .values({
        id: 'project',
        name: 'Project',
        repositoryWorkspaceId: 'desktop-repository',
      })
      .run();

    const createWorkspace = vi.fn(async () => ok(workspaceRecord('host-repository', '/repo')));
    const runtimes = {
      client: vi.fn(async () =>
        ok({
          git: {
            ensureRepository: vi.fn(async () =>
              ok({ rootPath: hostPathFromNative('/repo'), baseRef: 'main' })
            ),
          },
          workspaceRegistry: { createWorkspace },
        })
      ),
    } as unknown as Pick<RuntimeBroker, 'client'>;

    const result = await initializeRepository(
      {
        db: fixture.db,
        runtimes,
        projects: { invalidate: vi.fn(async () => undefined) },
      },
      'project'
    );

    expect(result).toMatchObject({
      success: true,
      data: { repositoryWorkspaceId: 'host-repository', baseRef: 'main' },
    });
    expect(fixture.db.select().from(projects).get()).toMatchObject({
      repositoryWorkspaceId: 'host-repository',
    });
    expect(registry.getLive('desktop-repository')).toBeUndefined();
    expect(registry.getLive('host-repository')).toMatchObject({
      id: 'host-repository',
      kind: 'repository',
      path: '/repo',
    });
  });

  it('turns a directory Project into a repository that can create worktrees', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-init-repo-')));
    const handle = await workspaceRegistryStore.openTemp();
    const registryRuntime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
    });
    const gitRuntime = new GitRuntime();
    const registryWire = createTestWire(
      workspaceRegistryContract,
      createWorkspaceRegistryController(registryRuntime)
    );
    const gitWire = createTestWire(gitContract, createGitController(gitRuntime));
    try {
      const projectPath = path.join(root, 'project');
      await fs.mkdir(projectPath);
      await fs.writeFile(path.join(projectPath, 'README.md'), 'project\n');
      const registered = await registryWire.client.createWorkspace({
        workspaceId: 'project-root',
        path: projectPath,
      });
      if (!registered.success) throw new Error(registered.error.type);
      expect(registered.data.kind).toBe('directory');
      const stored = registerRepositoryWorkspace(fixture.db, {
        project: { id: 'project', name: 'Project', baseRef: null },
        host: LOCAL_HOST_REF,
        record: registered.data,
      });
      expect(stored.success).toBe(true);
      const runtimes = {
        client: async () =>
          ok({ git: gitWire.client, workspaceRegistry: registryWire.client } as never),
      } as Pick<RuntimeBroker, 'client'>;

      const result = await initializeRepository(
        { db: fixture.db, runtimes, projects: { invalidate: async () => undefined } },
        'project'
      );

      expect(result).toMatchObject({
        success: true,
        data: { repositoryWorkspaceId: 'project-root', path: projectPath },
      });
      expect(registryRuntime.scanTargets()).toEqual([
        expect.objectContaining({
          id: 'project-root',
          kind: 'repository',
          observedStatus: 'present',
        }),
      ]);
      expect(createWorkspaceRegistry(fixture.db).getLive('project-root')).toMatchObject({
        kind: 'repository',
        path: projectPath,
      });

      execFileSync(
        'git',
        [
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.com',
          'commit',
          '-qm',
          'first',
          '--allow-empty',
        ],
        { cwd: projectPath }
      );
      const worktreePath = path.join(root, 'task');
      await expect(
        createWorktreeThroughRegistry(runtimes, {
          host: LOCAL_HOST_REF,
          repositoryWorkspaceId: 'project-root',
          repositoryPath: projectPath,
          workspaceId: 'task',
          branch: 'task',
          baseRef: 'HEAD',
          path: worktreePath,
          preservePatterns: [],
        })
      ).resolves.toEqual({ success: true, data: undefined });
      expect(registryRuntime.scanTargets()).toContainEqual(
        expect.objectContaining({ id: 'task', kind: 'worktree', parentId: 'project-root' })
      );
    } finally {
      await registryWire.dispose();
      await gitWire.dispose();
      registryRuntime.dispose();
      await gitRuntime.dispose();
      handle.close();
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10 });
    }
  });
});
