import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filesContract } from '@emdash/core/runtimes/files/api';
import { createFilesController, FilesRuntime } from '@emdash/core/runtimes/files/node';
import { gitContract } from '@emdash/core/runtimes/git/api';
import { createGitController, GitRuntime } from '@emdash/core/runtimes/git/node';
import { workspaceRegistryContract } from '@emdash/core/runtimes/workspace-registry/api';
import {
  createWorkspaceRegistryController,
  workspaceRegistryStore,
  WorkspaceRegistryRuntime,
} from '@emdash/core/runtimes/workspace-registry/node';
import { LocalAttachmentStore } from '@emdash/core/services/attachments/node';
import { ok } from '@emdash/shared';
import { createTestWire } from '@emdash/wire/testing';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createProvider } from '@core/features/projects/node/create-project-provider';
import type { Project } from '@core/primitives/projects/api';
import { projects, projectSettings } from '@core/services/app-db/node/schema';

// Attaches real projects through real files, Git and registry runtimes: commands from
// `.emdash.json` must never reach the stored settings, which run without approval.
describe('attaching a project with commands in .emdash.json', () => {
  const cleanups: (() => unknown)[] = [];
  let root: string;
  let repoPath: string;
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let attach: () => Promise<void>;
  let registry: ReturnType<typeof createTestWire<typeof workspaceRegistryContract>>['client'];

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-config-attach-')));
    cleanups.push(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10 }));
    repoPath = path.join(root, 'project');
    await fs.mkdir(repoPath);

    fixture = await openFixture('empty');
    cleanups.push(() => fixture.close());
    const handle = await workspaceRegistryStore.openTemp();
    cleanups.push(() => handle.close());
    const registryRuntime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
    });
    cleanups.push(() => registryRuntime.dispose());
    const files = new FilesRuntime();
    cleanups.push(() => files.dispose());
    const git = new GitRuntime();
    cleanups.push(() => git.dispose());
    const registryWire = createTestWire(
      workspaceRegistryContract,
      createWorkspaceRegistryController(registryRuntime)
    );
    const filesWire = createTestWire(filesContract, createFilesController(files));
    const gitWire = createTestWire(gitContract, createGitController(git));
    cleanups.push(
      () => registryWire.dispose(),
      () => filesWire.dispose(),
      () => gitWire.dispose()
    );
    registry = registryWire.client;

    await fixture.db.insert(projects).values({ id: 'project', name: 'Project' });
    attach = async () => {
      const attached = await createProvider(
        {
          db: fixture.db,
          createGitRepository: () => ({ getBaseRemote: async () => null }) as never,
          createGitRepositoryFetch: () => ({ start: () => {}, stop: () => {} }) as never,
          ensureAbsoluteDir: async () => ok(undefined),
          runtimes: {
            client: async () =>
              ok({
                git: gitWire.client,
                files: filesWire.client,
                terminals: {},
                workspaceRegistry: registry,
                hostSettings: { get: async () => ok({ settings: {} }) },
              } as never),
          },
          getProjectDefaults: async () => ({ tmuxByDefault: false }),
          taskSessions: { teardownAllForProject: async () => {} } as never,
        },
        {
          type: 'local',
          id: 'project',
          name: 'Project',
          path: repoPath,
          baseRef: 'main',
          repositoryWorkspaceId: 'root',
          createdAt: '',
          updatedAt: '',
        } as Project
      );
      if (!attached.success) throw new Error(JSON.stringify(attached.error));
      await attached.data.release();
    };
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const runGit = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: repoPath,
    });
  const writeConfig = (tag: string) =>
    fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({
        preservePatterns: ['.env.local'],
        shellSetup: `echo shell ${tag}`,
        scripts: {
          prepare: `echo prepare ${tag}`,
          setup: `echo setup ${tag}`,
          run: `echo run ${tag}`,
          teardown: `echo teardown ${tag}`,
        },
      })
    );

  it.each(['untracked', 'locally modified', 'committed', 'non-git directory'] as const)(
    'keeps commands from a(n) %s file pending',
    async (state) => {
      if (state !== 'non-git directory') {
        runGit('init', '-q', '-b', 'main');
        if (state !== 'untracked') {
          await writeConfig(state === 'committed' ? 'v1' : 'v0');
          runGit('add', '.');
        }
        runGit('commit', '-q', '--allow-empty', '-m', 'initial');
      }
      await writeConfig('v1');
      expect(await registry.createWorkspace({ workspaceId: 'root', path: repoPath })).toMatchObject(
        { success: true }
      );

      for (const tag of ['v1', 'v2']) {
        await writeConfig(tag);
        await registry.refresh({ workspaceId: 'root' });
        await attach();

        const config = await registry.getProjectConfig({ workspaceId: 'root' });
        if (!config.success) throw new Error(config.error.type);
        // A committed file stays the only source; otherwise its preserve patterns are imported.
        expect(config.data.personalConfig).toEqual(
          state === 'committed' ? {} : { preservePatterns: ['.env.local'] }
        );
        expect(config.data.legacyDesktopSettingsMigrated).toBe(true);
        expect(config.data.teamConfig).toMatchObject({
          status: 'pending',
          commands: { setup: `echo setup ${tag}` },
        });
        for (const field of ['prepare', 'setup', 'run', 'teardown', 'shellSetup'] as const) {
          expect(config.data.resolved[field]?.value, field).toBeUndefined();
        }
        const [row] = await fixture.db.select().from(projectSettings);
        expect(row?.shareableProjectSettingsJson).not.toContain('echo');
      }
    }
  );
});
