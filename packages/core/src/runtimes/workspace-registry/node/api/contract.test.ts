import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScope } from '@emdash/shared/concurrency';
import { ManualClock } from '@emdash/shared/testing';
import type { LiveUpdate } from '@emdash/wire/rpc';
import { pin, remote, snapshot } from '@emdash/wire/state';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- contract tests wire a real scripts runtime behind the registry, mirroring host composition (activation-scripts-via-terminals spec)
import { scriptsContract } from '#runtimes/scripts/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { createScriptsController } from '#runtimes/scripts/node/api/controller';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { ScriptsRuntime } from '#runtimes/scripts/node/runtime';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { ChildProcessPtySpawner } from '#runtimes/scripts/node/script-test-support';
import { workspaceRegistryContract } from '#runtimes/workspace-registry/api';
import { WorkspaceRecordStore } from '#runtimes/workspace-registry/node/persistence/record-store';
import {
  workspaceRegistryStore,
  type WorkspaceRegistryDb,
} from '#runtimes/workspace-registry/node/persistence/store';
import {
  WorkspaceRegistryRuntime,
  type WorkspaceRegistryRuntimeOptions,
} from '#runtimes/workspace-registry/node/runtime';
import { RegistryScanner } from '#runtimes/workspace-registry/node/scan/scanner';
import { WorkspaceScanScheduler } from '#runtimes/workspace-registry/node/scan/scheduler';
import { approveCurrentTeamConfig } from '#runtimes/workspace-registry/node/team-config-test-support';
import { WORKSPACE_USAGE_TTL_MS } from '#runtimes/workspace-registry/node/usage-cache';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import * as execApi from '#services/exec/api';
import { measureAbsolutePathUsage } from '#services/fs-usage/node';
import { nativeWatchBackend } from '#services/fs-watch/impl/native-backend';
import { createWatchService } from '#services/fs-watch/impl/watch-service';
import {
  eventually,
  exists,
  git,
  makeRepo,
  readRecords,
  TEST_USER_ENV,
} from '../registry-test-support';
import { createWorkspaceRegistryController } from './controller';

// Contract-seam tests for the host workspace registry (ADR 0005), against real SQLite
// and real git repositories in a temp dir. Property statements under test:
//
// - Sole writer: every mutation goes through the wire contract — the only client-facing
//   write path; the `records` live model is the sole read path.
// - Kind is host-detected, never client-supplied.
// - Identity: ids are minted by the caller on create verbs and never reused; path is a
//   mutable unique attribute, not the identity.
// - Deletes are idempotent facts, not desired state.

async function makeWorktree(repoPath: string, root: string, name: string): Promise<string> {
  const worktreePath = path.join(root, name);
  git(repoPath, 'worktree', 'add', worktreePath, '-b', `branch-${name}`);
  return await fs.realpath(worktreePath);
}

/** One lifecycle step from a wire record's runtime projection, by id. */
function lifecycleStep(
  record: { runtime: { lifecycle?: Array<{ id: string }> | null } | null } | undefined,
  id: string
) {
  return record?.runtime?.lifecycle?.find((step) => step.id === id);
}

describe('workspace registry contract', () => {
  let root: string;
  let handle: TempStoreHandle<WorkspaceRegistryDb>;
  let clock: ManualClock;
  let runtime: WorkspaceRegistryRuntime;
  let wire: TestWire<typeof workspaceRegistryContract>;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-registry-')));
    handle = await workspaceRegistryStore.openTemp();
    clock = new ManualClock(10_000);
    env = { ...process.env };
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock,
      env: async () => env,
    });
    wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    wire.dispose();
    runtime.dispose();
    handle.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function listRecords() {
    return readRecords(wire.client);
  }

  function rebuildRuntime(options: Partial<WorkspaceRegistryRuntimeOptions> = {}): void {
    wire.dispose();
    runtime.dispose();
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock,
      ...options,
    });
    wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));
  }

  function pinProjectConfig(workspaceId: string) {
    const scope = createScope({ label: `project-config-${workspaceId}` });
    const configs = remote(workspaceRegistryContract.projectConfig, wire.client.projectConfig, {
      scope,
    });
    const current = configs({ workspaceId }).states.current;
    pin(scope, [current]);
    return { scope, current };
  }

  it('createWorkspace detects a repository and the records model lists it', async () => {
    const repoPath = await makeRepo(root, 'repo');

    const created = await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    expect(created).toEqual({
      success: true,
      data: {
        id: 'ws-repo',
        kind: 'repository',
        path: repoPath,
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
        createdAt: 10_000,
        updatedAt: 10_000,
        lastObservedAt: 10_000,
        config: {
          scripts: { prepare: false, setup: false, run: false, teardown: false },
          preservePatterns: [],
          parseError: false,
        },
        runtime: null,
      },
    });

    const records = await listRecords();
    expect(Object.keys(records)).toEqual(['ws-repo']);
  });

  it('publishes record changes as structural patches instead of whole-map replacements', async () => {
    const directoryPath = path.join(root, 'diff-published-directory');
    await fs.mkdir(directoryPath);
    const lease = runtime.recordsHost.acquireState(undefined, 'list');
    const source = await lease.ready();
    const updates: LiveUpdate[] = [];
    const unsubscribe = await source.subscribe((update) => updates.push(update));

    try {
      await wire.client.createWorkspace({ workspaceId: 'ws-diff', path: directoryPath });

      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        delta: [expect.objectContaining({ op: 'add', path: ['ws-diff'] })],
      });
      expect(
        updates.every(
          (update) =>
            Array.isArray(update.delta) &&
            !update.delta.some((patch) => Array.isArray(patch.path) && patch.path.length === 0)
        )
      ).toBe(true);
    } finally {
      unsubscribe();
      await lease.release();
    }
  });

  it('createWorkspace detects a plain directory (including subdirectories of a repo)', async () => {
    const plain = path.join(root, 'plain');
    await fs.mkdir(plain);
    const created = await wire.client.createWorkspace({ workspaceId: 'ws-dir', path: plain });
    expect(created).toMatchObject({ success: true, data: { kind: 'directory' } });

    const repoPath = await makeRepo(root, 'repo-with-sub');
    const sub = path.join(repoPath, 'packages');
    await fs.mkdir(sub);
    const subCreated = await wire.client.createWorkspace({ workspaceId: 'ws-sub', path: sub });
    expect(subCreated).toMatchObject({ success: true, data: { kind: 'directory' } });
  });

  it.each(['config', 'gitfile'] as const)(
    'does not register a repository with broken %s',
    async (kind) => {
      const repoPath = await makeRepo(root, 'broken-repo');
      if (kind === 'config') {
        await fs.writeFile(path.join(repoPath, '.git', 'config'), '[broken\n');
      } else {
        await fs.rm(path.join(repoPath, '.git'), { recursive: true });
        await fs.writeFile(path.join(repoPath, '.git'), 'gitdir: missing-git-directory\n');
      }

      await expect(
        wire.client.createWorkspace({ workspaceId: 'ws-broken', path: repoPath })
      ).resolves.toMatchObject({
        success: false,
        error: {
          type: 'inspect-failed',
          path: repoPath,
          // Git 2.56 reworded the broken-gitfile error.
          message: expect.stringMatching(
            kind === 'config'
              ? /bad config line/
              : /not a git repository:|gitfile does not point to a valid repository:/
          ),
        },
      });
      expect(await listRecords()).toEqual({});
      expect(new WorkspaceRecordStore(handle).getByPath(repoPath)).toBeNull();
    }
  );

  it('does not register when Git is unavailable and allows retry after the host environment recovers', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const emptyPath = path.join(root, 'empty-path');
    await fs.mkdir(emptyPath);
    env = { ...process.env, PATH: emptyPath, Path: emptyPath };
    const input = { workspaceId: 'ws-retry', path: repoPath };

    await expect(wire.client.createWorkspace(input)).resolves.toMatchObject({
      success: false,
      error: { type: 'inspect-failed', message: expect.stringContaining('ENOENT') },
    });
    expect(await listRecords()).toEqual({});
    expect(new WorkspaceRecordStore(handle).getByPath(repoPath)).toBeNull();

    env = { ...process.env };
    await expect(wire.client.createWorkspace(input)).resolves.toMatchObject({
      success: true,
      data: { id: 'ws-retry', kind: 'repository' },
    });
  });

  it.each([
    [127, 'git launcher: command not found'],
    [null, 'Timed out after 10000ms'],
  ])('does not register after command failure %s: %s', async (exitCode, stderr) => {
    const repoPath = await makeRepo(root, 'repo');
    const exec = execApi.createBoundExec({ file: 'git', cwd: repoPath });
    vi.spyOn(exec, 'exec').mockRejectedValue(
      new execApi.ExecError('git', [], exitCode, '', stderr)
    );
    vi.spyOn(execApi, 'createBoundExec').mockReturnValue(exec);

    await expect(
      wire.client.createWorkspace({ workspaceId: 'ws-failed', path: repoPath })
    ).resolves.toEqual({
      success: false,
      error: { type: 'inspect-failed', path: repoPath, message: stderr },
    });
    expect(await listRecords()).toEqual({});
    expect(new WorkspaceRecordStore(handle).getByPath(repoPath)).toBeNull();
  });

  it('persists personal config and legacy imports for directory project roots', async () => {
    const directoryPath = path.join(root, 'plain-directory-config');
    await fs.mkdir(directoryPath);
    await wire.client.createWorkspace({ workspaceId: 'ws-directory-config', path: directoryPath });

    const patched = await wire.client.patchPersonalProjectConfig({
      workspaceId: 'ws-directory-config',
      patch: { scripts: { setup: 'personal setup' } },
    });
    expect(patched).toMatchObject({
      success: true,
      data: {
        repositoryId: 'ws-directory-config',
        personalConfig: { scripts: { setup: 'personal setup' } },
      },
    });

    const imported = await wire.client.importLegacyLifecycleSettings({
      workspaceId: 'ws-directory-config',
      settings: { scripts: { setup: 'legacy setup', run: 'legacy run' } },
    });
    expect(imported).toMatchObject({
      success: true,
      data: {
        personalConfig: { scripts: { setup: 'personal setup', run: 'legacy run' } },
        legacyDesktopSettingsMigrated: true,
      },
    });
  });

  it('createWorkspace on a worktree auto-registers the parent repository as adopted', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreePath = await makeWorktree(repoPath, root, 'wt-1');

    const created = await wire.client.createWorkspace({ workspaceId: 'ws-wt', path: worktreePath });
    expect(created).toMatchObject({
      success: true,
      data: {
        kind: 'worktree',
        path: worktreePath,
        origin: 'registered',
        gitAdminName: 'wt-1',
      },
    });
    if (!created.success) throw new Error('expected success');
    const parentId = created.data.parentId;
    expect(parentId).not.toBeNull();

    const records = await listRecords();
    expect(records[parentId!]).toMatchObject({
      kind: 'repository',
      path: repoPath,
      origin: 'adopted',
      parentId: null,
    });
  });

  it('createWorkspace replays idempotently and rejects a divergent path', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const first = await wire.client.createWorkspace({ workspaceId: 'ws-1', path: repoPath });
    const replay = await wire.client.createWorkspace({ workspaceId: 'ws-1', path: repoPath });
    if (!first.success || !replay.success) throw new Error('createWorkspace failed');
    // The config summary is a live-model projection and may fill in between the two
    // calls; replay idempotency is a property of the durable record.
    const { config: _firstConfig, ...firstRest } = first.data;
    const { config: _replayConfig, ...replayRest } = replay.data;
    expect(replayRest).toEqual(firstRest);

    const other = path.join(root, 'other');
    await fs.mkdir(other);
    const divergent = await wire.client.createWorkspace({ workspaceId: 'ws-1', path: other });
    expect(divergent).toMatchObject({
      success: false,
      error: { type: 'immutable-field-mismatch', workspaceId: 'ws-1' },
    });
  });

  it('resolves the project root team config for worktrees and preserves personal config on record writes', async () => {
    const repoPath = await makeRepo(root, 'config-repo');
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({
        preservePatterns: ['repo/**'],
        scripts: { setup: 'repo setup', run: 'repo run' },
      })
    );
    expect(
      (await wire.client.createWorkspace({ workspaceId: 'ws-config-repo', path: repoPath })).success
    ).toBe(true);
    await approveCurrentTeamConfig(wire.client, 'ws-config-repo');

    const worktreePath = await makeWorktree(repoPath, root, 'config-wt');
    await fs.writeFile(
      path.join(worktreePath, '.emdash.json'),
      JSON.stringify({
        preservePatterns: ['worktree/**'],
        scripts: { setup: 'worktree setup', run: 'worktree run' },
      })
    );
    expect(
      (
        await wire.client.createWorkspace({
          workspaceId: 'ws-config-wt',
          path: worktreePath,
        })
      ).success
    ).toBe(true);

    const patched = await wire.client.patchPersonalProjectConfig({
      workspaceId: 'ws-config-wt',
      patch: { scripts: { setup: 'personal setup' } },
    });
    expect(patched).toMatchObject({
      success: true,
      data: {
        repositoryId: 'ws-config-repo',
        resolved: {
          preservePatterns: { value: ['repo/**'], from: 'team' },
          setup: { value: 'personal setup', from: 'personal' },
          run: { value: 'repo run', from: 'team' },
        },
      },
    });

    // Observation writes intentionally exclude personalConfig, so scans cannot erase
    // personal settings while updating the durable workspace record.
    const store = new WorkspaceRecordStore(handle);
    const repository = store.get('ws-config-repo');
    if (!repository) throw new Error('repository record missing');
    store.update({ ...repository, updatedAt: 11_000 });

    rebuildRuntime();

    const repositoryConfig = await wire.client.getProjectConfig({
      workspaceId: 'ws-config-repo',
    });
    const worktreeConfig = await wire.client.getProjectConfig({ workspaceId: 'ws-config-wt' });
    expect(repositoryConfig).toMatchObject({
      success: true,
      data: {
        resolved: {
          setup: { value: 'personal setup', from: 'personal' },
          run: { value: 'repo run', from: 'team' },
        },
      },
    });
    expect(worktreeConfig).toMatchObject({
      success: true,
      data: {
        resolved: {
          setup: { value: 'personal setup', from: 'personal' },
          run: { value: 'repo run', from: 'team' },
        },
        personalConfig: { scripts: { setup: 'personal setup' } },
        sources: {
          preservePatterns: [
            expect.objectContaining({
              workspaceId: 'ws-config-repo',
              value: ['repo/**'],
            }),
          ],
          run: expect.arrayContaining([
            expect.objectContaining({ workspaceId: 'ws-config-repo', value: 'repo run' }),
          ]),
        },
      },
    });
  });

  it('publishes the initial project config snapshot for a workspace key', async () => {
    const workspacePath = path.join(root, 'live-config');
    await fs.mkdir(workspacePath);
    await fs.writeFile(
      path.join(workspacePath, '.emdash.json'),
      JSON.stringify({ scripts: { setup: 'team setup' } })
    );
    await wire.client.createWorkspace({ workspaceId: 'ws-live-config', path: workspacePath });
    await approveCurrentTeamConfig(wire.client, 'ws-live-config');

    const configs = remote(workspaceRegistryContract.projectConfig, wire.client.projectConfig);
    const current = configs({ workspaceId: 'ws-live-config' }).states.current;
    try {
      await current.refresh();
      expect(snapshot(current).value).toMatchObject({
        workspaceId: 'ws-live-config',
        repositoryId: 'ws-live-config',
        resolved: {
          setup: { value: 'team setup', from: 'team' },
          autoRunSetup: { value: true, from: 'built-in' },
        },
      });
    } finally {
      await configs.dispose();
    }
  });

  it('updates the project config model after personal config patches and imports', async () => {
    const workspacePath = path.join(root, 'live-personal');
    await fs.mkdir(workspacePath);
    await wire.client.createWorkspace({ workspaceId: 'ws-live-personal', path: workspacePath });

    const { scope, current } = pinProjectConfig('ws-live-personal');
    await current.refresh();

    await wire.client.patchPersonalProjectConfig({
      workspaceId: 'ws-live-personal',
      patch: { scripts: { setup: 'personal setup' } },
    });

    try {
      await eventually(async () => {
        expect(snapshot(current).value?.resolved.setup).toEqual({
          value: 'personal setup',
          from: 'personal',
        });
      });
      await wire.client.importLegacyLifecycleSettings({
        workspaceId: 'ws-live-personal',
        settings: { scripts: { teardown: 'imported teardown' } },
      });
      await eventually(async () => {
        expect(snapshot(current).value?.resolved.teardown).toEqual({
          value: 'imported teardown',
          from: 'personal',
        });
      });
    } finally {
      await scope.dispose();
    }
  });

  it('updates the project config model after the team file changes', async () => {
    const workspacePath = path.join(root, 'live-team');
    await fs.mkdir(workspacePath);
    await fs.writeFile(
      path.join(workspacePath, '.emdash.json'),
      JSON.stringify({ scripts: { setup: 'first setup' } })
    );
    await wire.client.createWorkspace({ workspaceId: 'ws-live-team', path: workspacePath });

    const { scope, current } = pinProjectConfig('ws-live-team');
    await current.refresh();

    await fs.writeFile(
      path.join(workspacePath, '.emdash.json'),
      JSON.stringify({ scripts: { setup: 'second setup' } })
    );
    await wire.client.refresh({ workspaceId: 'ws-live-team' });
    await eventually(async () => {
      expect(snapshot(current).value?.teamConfig).toMatchObject({
        status: 'pending',
        commands: { setup: 'second setup' },
      });
    });
    expect(snapshot(current).value?.resolved.setup).toBeUndefined();
    await approveCurrentTeamConfig(wire.client, 'ws-live-team');

    try {
      await eventually(async () => {
        expect(snapshot(current).value?.resolved.setup).toEqual({
          value: 'second setup',
          from: 'team',
        });
      });
    } finally {
      await scope.dispose();
    }
  });

  it('updates the project config model after host settings change', async () => {
    let shellSetup = 'first host setup';
    rebuildRuntime({ getHostSettings: async () => ({ shellSetup }) });

    const workspacePath = path.join(root, 'live-host');
    await fs.mkdir(workspacePath);
    await wire.client.createWorkspace({ workspaceId: 'ws-live-host', path: workspacePath });

    const { scope, current } = pinProjectConfig('ws-live-host');
    await current.refresh();
    expect(snapshot(current).value?.resolved.shellSetup).toEqual({
      value: 'first host setup',
      from: 'host-default',
    });

    shellSetup = 'second host setup';
    runtime.hostSettingsChanged();

    try {
      await eventually(async () => {
        expect(snapshot(current).value?.resolved.shellSetup).toEqual({
          value: 'second host setup',
          from: 'host-default',
        });
      });
    } finally {
      await scope.dispose();
    }
  });

  it('keeps project config sources rooted at the repository when membership changes', async () => {
    const repoPath = await makeRepo(root, 'live-membership');
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ scripts: { setup: 'shared setup' } })
    );
    git(repoPath, 'add', '.emdash.json');
    git(repoPath, 'commit', '-m', 'add config');
    await wire.client.createWorkspace({ workspaceId: 'ws-live-membership', path: repoPath });

    const { scope, current } = pinProjectConfig('ws-live-membership');
    await current.refresh();
    expect(snapshot(current).value?.sources.setup).toHaveLength(1);

    const created = await wire.client.createWorktree({
      workspaceId: 'wt-live-membership',
      repositoryId: 'ws-live-membership',
      path: path.join(root, 'live-membership-worktree'),
      branch: 'live-membership-worktree',
      baseRef: 'main',
      preservePatterns: [],
    });
    expect(created.success).toBe(true);

    try {
      await eventually(async () => {
        expect(snapshot(current).value?.sources.setup).toEqual([
          expect.objectContaining({ workspaceId: 'ws-live-membership' }),
        ]);
      });
      await wire.client.deleteWorkspace({ workspaceId: 'wt-live-membership' });
      await eventually(async () => {
        expect(snapshot(current).value?.sources.setup).toEqual([
          expect.objectContaining({ workspaceId: 'ws-live-membership' }),
        ]);
      });
    } finally {
      await scope.dispose();
    }
  });

  it('imports legacy lifecycle settings only once and persists the marker separately', async () => {
    const repoPath = await makeRepo(root, 'legacy-config-repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-legacy-config', path: repoPath });
    await wire.client.patchPersonalProjectConfig({
      workspaceId: 'ws-legacy-config',
      patch: { scripts: { setup: 'personal setup' }, autoRunRun: true },
    });

    const imported = await wire.client.importLegacyLifecycleSettings({
      workspaceId: 'ws-legacy-config',
      settings: {
        scripts: { setup: 'legacy setup', teardown: 'legacy teardown' },
        autoRunSetup: false,
        autoRunRun: false,
      },
    });
    expect(imported).toMatchObject({
      success: true,
      data: {
        personalConfig: {
          scripts: { setup: 'personal setup', teardown: 'legacy teardown' },
          autoRunSetup: false,
          autoRunRun: true,
        },
        legacyDesktopSettingsMigrated: true,
      },
    });

    await wire.client.importLegacyLifecycleSettings({
      workspaceId: 'ws-legacy-config',
      settings: { scripts: { run: 'late legacy run' } },
    });
    rebuildRuntime();

    const restarted = await wire.client.getProjectConfig({ workspaceId: 'ws-legacy-config' });
    expect(restarted).toMatchObject({
      success: true,
      data: {
        personalConfig: {
          scripts: { setup: 'personal setup', teardown: 'legacy teardown' },
        },
        legacyDesktopSettingsMigrated: true,
      },
    });
    expect(restarted).not.toMatchObject({
      data: { personalConfig: { scripts: { run: 'late legacy run' } } },
    });
  });

  it('createWorkspace returns the canonical record to a second registrant of the same path', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-a', path: repoPath });

    const second = await wire.client.createWorkspace({ workspaceId: 'ws-b', path: repoPath });
    expect(second).toMatchObject({
      success: true,
      data: { id: 'ws-a', path: repoPath },
    });
  });

  it('createWorkspace errors on a nonexistent path', async () => {
    const missing = path.join(root, 'does-not-exist');
    const created = await wire.client.createWorkspace({ workspaceId: 'ws-x', path: missing });
    expect(created).toEqual({
      success: false,
      error: { type: 'path-not-found', path: missing },
    });
  });

  it('deleteWorkspace unregisters without touching disk and is idempotent', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-1', path: repoPath });

    const deleted = await wire.client.deleteWorkspace({ workspaceId: 'ws-1' });
    expect(deleted).toEqual({ success: true, data: undefined });
    expect(await listRecords()).toEqual({});
    // The artifact is untouched.
    await fs.access(path.join(repoPath, 'README.md'));

    const again = await wire.client.deleteWorkspace({ workspaceId: 'ws-1' });
    expect(again).toEqual({ success: true, data: undefined });
    const absent = await wire.client.deleteWorkspace({ workspaceId: 'never-existed' });
    expect(absent).toEqual({ success: true, data: undefined });
  });

  it('refresh observes git state with untracked lines counted as additions', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreePath = await makeWorktree(repoPath, root, 'wt-1');
    const created = await wire.client.createWorkspace({ workspaceId: 'ws-wt', path: worktreePath });
    expect(created).toMatchObject({ success: true });

    // Only untracked changes: a new 3-line file plus an ignored file that must not count.
    await fs.writeFile(path.join(worktreePath, 'new-file.txt'), 'one\ntwo\nthree\n');
    await fs.writeFile(path.join(worktreePath, '.gitignore'), 'ignored.txt\n');
    await fs.writeFile(path.join(worktreePath, 'ignored.txt'), 'x\n'.repeat(100));

    const refreshed = await wire.client.refresh({ workspaceId: 'ws-wt' });
    expect(refreshed).toEqual({ success: true, data: undefined });

    const records = await listRecords();
    const record = records['ws-wt']!;
    expect(record.git).toMatchObject({
      branch: 'branch-wt-1',
      dirty: true,
      // 3 lines from new-file.txt + 1 line from .gitignore; ignored.txt excluded.
      diffStats: { added: 4, deleted: 0 },
    });
  });

  it('refresh adopts hand-made worktrees and un-adopts vanished ones', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const worktreePath = await makeWorktree(repoPath, root, 'hand-made');
    await fs.writeFile(
      path.join(worktreePath, '.emdash.json'),
      JSON.stringify({ scripts: { run: 'adopted run' } })
    );

    await wire.client.refresh({});
    let records = await listRecords();
    const adopted = Object.values(records).find((record) => record.path === worktreePath);
    expect(adopted).toMatchObject({
      kind: 'worktree',
      origin: 'adopted',
      parentId: 'ws-repo',
      gitAdminName: 'hand-made',
      observedStatus: 'present',
      config: { scripts: { run: false }, parseError: false },
    });

    // Deleted on disk: the adopted record follows the disk and disappears.
    await fs.rm(worktreePath, { recursive: true, force: true });
    await wire.client.refresh({});
    records = await listRecords();
    expect(Object.values(records).some((record) => record.path === worktreePath)).toBe(false);
  });

  it('refresh flips vanished registered workspaces to missing and back', async () => {
    const plain = path.join(root, 'plain');
    await fs.mkdir(plain);
    await wire.client.createWorkspace({ workspaceId: 'ws-dir', path: plain });

    await fs.rm(plain, { recursive: true, force: true });
    await wire.client.refresh({});
    let records = await listRecords();
    expect(records['ws-dir']).toMatchObject({ observedStatus: 'missing' });

    await fs.mkdir(plain);
    await wire.client.refresh({});
    records = await listRecords();
    expect(records['ws-dir']).toMatchObject({ observedStatus: 'present' });
  });

  it('refresh relinks a moved worktree by its admin name, preserving identity', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreePath = await makeWorktree(repoPath, root, 'movable');
    await wire.client.createWorkspace({ workspaceId: 'ws-moved', path: worktreePath });

    const movedPath = path.join(root, 'relocated');
    git(repoPath, 'worktree', 'move', worktreePath, movedPath);

    await wire.client.refresh({});
    const records = await listRecords();
    expect(records['ws-moved']).toMatchObject({
      id: 'ws-moved',
      path: await fs.realpath(movedPath),
      gitAdminName: 'movable',
      observedStatus: 'present',
    });
  });

  it('measureUsage reports total and reclaimable git-ignored artifact bytes by workspace id', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await fs.writeFile(path.join(repoPath, '.gitignore'), 'dist/\n');
    git(repoPath, 'add', '.gitignore');
    git(repoPath, 'commit', '-m', 'ignore dist');
    await fs.mkdir(path.join(repoPath, 'dist'));
    await fs.writeFile(path.join(repoPath, 'dist', 'bundle.js'), 'x'.repeat(4_096));
    await wire.client.createWorkspace({ workspaceId: 'ws-usage', path: repoPath });

    const measured = await wire.client.measureUsage({ workspaceId: 'ws-usage' });
    expect(measured).toMatchObject({ success: true, data: { errors: [] } });
    if (!measured.success) throw new Error('expected success');
    expect(measured.data.artifactBytes).toBeGreaterThan(0);
    expect(measured.data.totalBytes).toBeGreaterThanOrEqual(measured.data.artifactBytes);
  });

  it('measureUsage skips nested workspaces measured alongside, so each byte counts once', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const worktreeRoot = path.join(repoPath, '.claude', 'worktrees');
    await fs.mkdir(worktreeRoot, { recursive: true });
    const nestedPath = await makeWorktree(repoPath, worktreeRoot, 'nested');
    await fs.writeFile(path.join(nestedPath, 'build.bin'), 'x'.repeat(64_000));
    const toolsPath = path.join(repoPath, 'tools');
    await fs.mkdir(toolsPath);
    await fs.writeFile(path.join(toolsPath, 'tool.bin'), 'x'.repeat(16_000));
    const elsewherePath = await makeRepo(root, 'elsewhere');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await wire.client.createWorkspace({ workspaceId: 'ws-nested', path: nestedPath });
    await wire.client.createWorkspace({ workspaceId: 'ws-tools', path: toolsPath });
    await wire.client.createWorkspace({ workspaceId: 'ws-elsewhere', path: elsewherePath });

    const repository = await wire.client.measureUsage({
      workspaceId: 'ws-repo',
      // Self, unknown, and non-nested ids are ignored; only measured-alongside rows are skipped.
      excludeWorkspaceIds: ['ws-repo', 'ws-nested', 'ws-elsewhere', 'unknown'],
    });
    const nested = await wire.client.measureUsage({ workspaceId: 'ws-nested' });
    const fullTree = await measureAbsolutePathUsage(repoPath, '');

    if (!repository.success || !nested.success) throw new Error('expected usage');
    // The unlisted `tools` workspace stays in the repository's count; the worktree moves out.
    expect(repository.data.totalBytes + nested.data.totalBytes).toBe(fullTree.exclusiveDiskBytes);
    expect(nested.data.totalBytes).toBeGreaterThanOrEqual(64_000);
  });

  it('measureUsage serves a recent measurement until it expires', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-usage', path: repoPath });
    const first = await wire.client.measureUsage({ workspaceId: 'ws-usage' });
    await fs.writeFile(path.join(repoPath, 'grown.bin'), 'x'.repeat(64_000));

    const cached = await wire.client.measureUsage({ workspaceId: 'ws-usage' });
    await clock.advanceBy(WORKSPACE_USAGE_TTL_MS);
    const remeasured = await wire.client.measureUsage({ workspaceId: 'ws-usage' });

    if (!first.success || !cached.success || !remeasured.success) {
      throw new Error('expected usage');
    }
    expect(cached.data).toEqual(first.data);
    expect(remeasured.data.totalBytes).toBeGreaterThanOrEqual(first.data.totalBytes + 64_000);
  });

  it('measureUsage of an unknown workspaceId is a typed not-found error', async () => {
    const measured = await wire.client.measureUsage({ workspaceId: 'unknown' });
    expect(measured).toEqual({
      success: false,
      error: { type: 'workspace-not-found', workspaceId: 'unknown' },
    });
  });

  it('refresh of an unknown id is a typed not-found error', async () => {
    const refreshed = await wire.client.refresh({ workspaceId: 'unknown' });
    expect(refreshed).toEqual({
      success: false,
      error: { type: 'workspace-not-found', workspaceId: 'unknown' },
    });
  });

  it('createWorktree returns at agent-spawnable; artifacts and push land in the background', async () => {
    const repoPath = await makeRepo(root, 'repo');
    // The task starts from origin but publishes to a distinct project push remote.
    const originPath = path.join(root, 'origin.git');
    const forkPath = path.join(root, 'fork.git');
    git(root, 'init', '--bare', originPath);
    git(root, 'init', '--bare', forkPath);
    git(repoPath, 'remote', 'add', 'origin', originPath);
    git(repoPath, 'remote', 'add', 'fork', forkPath);
    git(repoPath, 'push', '-u', 'origin', 'main');
    // Gitignored artifacts: only the ones named in preservePatterns ride the
    // background copy; everything else ignored stays behind.
    await fs.writeFile(path.join(repoPath, '.gitignore'), '.env*\nnode_modules/\n');
    await fs.writeFile(
      path.join(repoPath, '.emdash.json'),
      JSON.stringify({ preservePatterns: ['.env.team'] })
    );
    await fs.writeFile(path.join(repoPath, '.env.personal'), 'PERSONAL=1\n');
    await fs.writeFile(path.join(repoPath, '.env.team'), 'TEAM=1\n');
    await fs.writeFile(path.join(repoPath, '.env.input'), 'INPUT=1\n');
    await fs.mkdir(path.join(repoPath, 'node_modules', 'dep'), { recursive: true });
    await fs.writeFile(path.join(repoPath, 'node_modules', 'dep', 'index.js'), 'ok\n');
    git(repoPath, 'add', '.gitignore', '.emdash.json');
    git(repoPath, 'commit', '-m', 'ignore env');
    git(repoPath, 'push', 'origin', 'main');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await wire.client.patchPersonalProjectConfig({
      workspaceId: 'ws-repo',
      patch: { preservePatterns: ['.env.personal'] },
    });

    const worktreePath = path.join(root, 'feature-wt');
    const created = await wire.client.createWorktree({
      workspaceId: 'ws-new',
      repositoryId: 'ws-repo',
      branch: 'feature/new',
      baseRef: 'origin/main',
      path: worktreePath,
      preservePatterns: ['.env.input'],
      publish: { remote: 'fork' },
    });
    // The verb returns at agent-spawnable: worktree checked out, background pending.
    expect(created).toMatchObject({
      success: true,
      data: {
        id: 'ws-new',
        kind: 'worktree',
        parentId: 'ws-repo',
        origin: 'registered',
        observedStatus: 'present',
        creation: { branch: 'feature/new', baseRef: 'origin/main', requestedPath: worktreePath },
        lastCreateOutcome: { status: 'succeeded' },
        git: { branch: 'feature/new' },
      },
    });
    if (!created.success) throw new Error('expected success');
    expect(created.data.gitAdminName).not.toBeNull();
    // No push happened on the critical path.
    expect(git(repoPath, 'ls-remote', '--heads', 'fork', 'feature/new')).toBe('');

    // The background steps settle: artifacts cloned, branch pushed, statuses durable.
    await eventually(async () => {
      const records = await listRecords();
      expect(lifecycleStep(records['ws-new'], 'copy-artifacts')).toMatchObject({
        status: 'succeeded',
      });
      expect(lifecycleStep(records['ws-new'], 'push-branch')).toMatchObject({
        status: 'succeeded',
      });
    });
    await fs.access(path.join(created.data.path, '.env.personal'));
    await expect(fs.access(path.join(created.data.path, '.env.team'))).rejects.toThrow();
    await expect(fs.access(path.join(created.data.path, '.env.input'))).rejects.toThrow();
    // The unnamed ignored artifact (node_modules) is deliberately not copied.
    await expect(fs.access(path.join(created.data.path, 'node_modules'))).rejects.toThrow();
    // The copy step records the matched entry count for the Activity description.
    const records = await listRecords();
    expect(lifecycleStep(records['ws-new'], 'copy-artifacts')).toMatchObject({
      params: { fileCount: 1 },
    });
    expect(git(repoPath, 'ls-remote', '--heads', 'fork', 'feature/new')).toContain(
      'refs/heads/feature/new'
    );
    expect(git(repoPath, 'ls-remote', '--heads', 'origin', 'feature/new')).toBe('');
    expect(git(repoPath, 'config', 'branch.feature/new.remote')).toBe('fork');
    expect(git(repoPath, 'config', 'branch.feature/new.merge')).toBe('refs/heads/feature/new');
    // git status in the new worktree stays clean — artifacts are all ignored.
    expect(git(created.data.path, 'status', '--porcelain')).toBe('');
  });

  it('concurrent worktree creations against one repository both succeed unserialized', async () => {
    // Spec (git concurrency model): per-repository creation serialization is dropped;
    // git's own locking suffices for parallel `worktree add` calls.
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });

    const [first, second] = await Promise.all([
      wire.client.createWorktree({
        workspaceId: 'wt-first',
        repositoryId: 'ws-repo',
        branch: 'parallel/first',
        baseRef: 'main',
        path: path.join(root, 'parallel-first'),
        preservePatterns: [],
      }),
      wire.client.createWorktree({
        workspaceId: 'wt-second',
        repositoryId: 'ws-repo',
        branch: 'parallel/second',
        baseRef: 'main',
        path: path.join(root, 'parallel-second'),
        preservePatterns: [],
      }),
    ]);

    expect(first).toMatchObject({ success: true, data: { observedStatus: 'present' } });
    expect(second).toMatchObject({ success: true, data: { observedStatus: 'present' } });
    const worktrees = git(repoPath, 'worktree', 'list', '--porcelain');
    expect(worktrees).toContain('parallel-first');
    expect(worktrees).toContain('parallel-second');
  });

  it('createWorktree failure records the stage durably and keeps the record', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });

    const worktreePath = path.join(root, 'doomed-wt');
    const created = await wire.client.createWorktree({
      workspaceId: 'ws-doomed',
      repositoryId: 'ws-repo',
      branch: 'feature/doomed',
      baseRef: 'refs/heads/does-not-exist',
      path: worktreePath,
      preservePatterns: [],
    });
    expect(created).toMatchObject({
      success: false,
      error: { type: 'stage-failed', stage: 'add-worktree' },
    });

    const records = await listRecords();
    expect(records['ws-doomed']).toMatchObject({
      observedStatus: 'missing',
      lastCreateOutcome: { status: 'failed', stage: 'add-worktree' },
    });
    // The failed pipeline leaves a failed lifecycle step carrying git's message.
    expect(lifecycleStep(records['ws-doomed'], 'create-worktree')).toMatchObject({
      status: 'failed',
    });
  });

  it('createWorktree replays: succeeded is a no-op, a failed push retries manually, divergent errors', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const worktreePath = path.join(root, 'retry-wt');
    const input = {
      workspaceId: 'ws-retry',
      repositoryId: 'ws-repo',
      branch: 'feature/retry',
      baseRef: 'main',
      path: worktreePath,
      preservePatterns: [],
      // No remote: the background push fails, but never the creation itself.
      publish: { remote: 'origin' },
    };

    const first = await wire.client.createWorktree(input);
    expect(first).toMatchObject({
      success: true,
      data: { lastCreateOutcome: { status: 'succeeded' } },
    });

    // The push failure is a durable, non-blocking "branch not pushed" state.
    await eventually(async () => {
      const records = await listRecords();
      expect(lifecycleStep(records['ws-retry'], 'push-branch')).toMatchObject({
        status: 'failed',
      });
    });

    const replay = await wire.client.createWorktree(input);
    expect(replay).toMatchObject({
      success: true,
      data: { lastCreateOutcome: { status: 'succeeded' } },
    });

    // The transient condition clears; one manual retry pushes the branch.
    const originPath = path.join(root, 'origin.git');
    git(root, 'init', '--bare', originPath);
    git(repoPath, 'remote', 'add', 'origin', originPath);
    const retried = await wire.client.retryStep({ workspaceId: 'ws-retry', step: 'push-branch' });
    expect(retried).toMatchObject({ success: true });
    if (!retried.success) throw new Error('expected success');
    expect(lifecycleStep(retried.data, 'push-branch')).toMatchObject({ status: 'succeeded' });
    expect(git(repoPath, 'ls-remote', '--heads', 'origin', 'feature/retry')).toContain(
      'refs/heads/feature/retry'
    );

    const divergent = await wire.client.createWorktree({ ...input, baseRef: 'other-base' });
    expect(divergent).toMatchObject({
      success: false,
      error: { type: 'immutable-field-mismatch', workspaceId: 'ws-retry' },
    });

    const divergentGitSetup = await wire.client.createWorktree({
      ...input,
      gitSetup: { followRef: true },
    });
    expect(divergentGitSetup).toMatchObject({
      success: false,
      error: { type: 'immutable-field-mismatch', workspaceId: 'ws-retry' },
    });

    const orderedGitSetup = {
      breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/10' },
      followRef: true,
    };
    const orderedInput = {
      ...input,
      workspaceId: 'ws-ordered-git-setup',
      branch: 'feature/ordered-git-setup',
      path: path.join(root, 'ordered-git-setup-wt'),
      gitSetup: orderedGitSetup,
    };
    const ordered = await wire.client.createWorktree(orderedInput);
    expect(ordered).toMatchObject({
      success: true,
      data: { lastCreateOutcome: { status: 'succeeded' } },
    });
    const reordered = await runtime.createWorktree({
      ...orderedInput,
      gitSetup: { followRef: true, breadcrumb: orderedGitSetup.breadcrumb },
    });
    expect(reordered).toMatchObject({
      success: true,
      data: { lastCreateOutcome: { status: 'succeeded' } },
    });

    // Teardown deletes the repositories: let the background push and fetch finish first.
    await eventually(async () => {
      const records = await listRecords();
      for (const step of ['push-branch', 'fetch-refs']) {
        expect(lifecycleStep(records['ws-ordered-git-setup'], step)).toMatchObject({
          status: expect.stringMatching(/succeeded|skipped/),
        });
      }
    });
  });

  it('an interrupted creation reads as started with no overlay and retries to success', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const worktreePath = path.join(root, 'interrupted-wt');

    // Simulated daemon crash mid-flight: the durable registration exists ('started'),
    // the pipeline never finished, and the rebuilt runtime has no overlay.
    const store = new WorkspaceRecordStore(handle);
    store.insert({
      id: 'ws-interrupted',
      kind: 'worktree',
      path: worktreePath,
      parentId: 'ws-repo',
      origin: 'registered',
      gitAdminName: null,
      observedStatus: 'missing',
      creation: { branch: 'feature/interrupted', baseRef: 'main', requestedPath: worktreePath },
      lastCreateOutcome: { status: 'started', at: 9_000 },
      lifecycle: null,
      lastRemovalAttempt: null,
      git: null,
      lastActivatedAt: null,
      createdAt: 9_000,
      updatedAt: 9_000,
      lastObservedAt: 9_000,
    });
    rebuildRuntime();

    const records = await listRecords();
    expect(records['ws-interrupted']).toMatchObject({
      lastCreateOutcome: { status: 'started' },
      observedStatus: 'missing',
      runtime: null,
    });

    // The host never re-converges on its own — only a client retry resolves it.
    const retried = await wire.client.createWorktree({
      workspaceId: 'ws-interrupted',
      repositoryId: 'ws-repo',
      branch: 'feature/interrupted',
      baseRef: 'main',
      path: worktreePath,
      preservePatterns: [],
    });
    expect(retried).toMatchObject({
      success: true,
      data: { observedStatus: 'present', lastCreateOutcome: { status: 'succeeded' } },
    });
  });

  it('createWorktree with gitSetup materializes the PR head branch and persists the block', async () => {
    const repoPath = await makeRepo(root, 'repo');
    // A local "remote" carrying a PR-style ref whose commit is not on main.
    const seed = await makeRepo(root, 'seed');
    git(seed, 'checkout', '-b', 'pr-source');
    await fs.writeFile(path.join(seed, 'pr-change.txt'), 'from the PR\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-m', 'pr change');
    const prHeadOid = git(seed, 'rev-parse', 'HEAD');
    const originPath = path.join(root, 'origin.git');
    git(root, 'init', '--bare', originPath);
    git(seed, 'push', originPath, 'main', 'HEAD:refs/pull/7/head');
    git(repoPath, 'remote', 'add', 'origin', originPath);
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });

    const worktreePath = path.join(root, 'pr-wt');
    const gitSetup = {
      fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/7/head' },
      upstream: { remote: 'origin', mergeRef: 'refs/pull/7/head' },
      breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/7' },
      followRef: true,
    };
    // baseRef omitted: fetchBranch materializes the branch instead.
    const created = await wire.client.createWorktree({
      workspaceId: 'ws-pr',
      repositoryId: 'ws-repo',
      branch: 'pr/7/fix',
      path: worktreePath,
      preservePatterns: [],
      gitSetup,
    });

    expect(created).toMatchObject({
      success: true,
      data: {
        observedStatus: 'present',
        creation: {
          branch: 'pr/7/fix',
          baseRef: null,
          requestedPath: worktreePath,
          gitSetup,
        },
        lastCreateOutcome: { status: 'succeeded' },
        git: { branch: 'pr/7/fix' },
      },
    });
    if (!created.success) throw new Error('expected success');
    // The branch sits at the fetched OID with the worktree checked out on it.
    expect(git(repoPath, 'rev-parse', 'refs/heads/pr/7/fix')).toBe(prHeadOid);
    expect(git(created.data.path, 'branch', '--show-current')).toBe('pr/7/fix');
    // Upstream tracking and the PR breadcrumb landed as branch-scoped config.
    expect(git(repoPath, 'config', 'branch.pr/7/fix.remote')).toBe('origin');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.merge')).toBe('refs/pull/7/head');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.emdash-pr-url')).toBe(
      'https://github.com/acme/repo/pull/7'
    );
    // Both new step ids appear in the lifecycle projection.
    expect(lifecycleStep(created.data, 'fetch-branch')).toMatchObject({ status: 'succeeded' });
    expect(lifecycleStep(created.data, 'configure-branch')).toMatchObject({
      status: 'succeeded',
    });
    // No baseRef, nothing to freshen: the advisory fetch-refs step never applies.
    expect(lifecycleStep(created.data, 'fetch-refs')).toBeUndefined();
  });

  it('createWorktree gitSetup fetch failure is a stage-tagged fetch-branch failure', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const originPath = path.join(root, 'origin.git');
    git(root, 'init', '--bare', originPath);
    git(repoPath, 'remote', 'add', 'origin', originPath);
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });

    const created = await wire.client.createWorktree({
      workspaceId: 'ws-doomed',
      repositoryId: 'ws-repo',
      branch: 'pr/9/missing',
      path: path.join(root, 'doomed-wt'),
      preservePatterns: [],
      gitSetup: {
        fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/9/head' },
        breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/9' },
      },
    });
    expect(created).toMatchObject({
      success: false,
      error: { type: 'stage-failed', stage: 'fetch-branch' },
    });

    const records = await listRecords();
    expect(records['ws-doomed']).toMatchObject({
      observedStatus: 'missing',
      lastCreateOutcome: { status: 'failed', stage: 'fetch-branch' },
    });
    expect(lifecycleStep(records['ws-doomed'], 'fetch-branch')).toMatchObject({
      status: 'failed',
    });
    // Rollback left no debris branch from this attempt.
    expect(git(repoPath, 'branch', '--list', 'pr/9/missing')).toBe('');
  });

  it('replaying a gitSetup creation interrupted mid-pipeline reuses the branch and configures', async () => {
    const repoPath = await makeRepo(root, 'repo');
    const seed = await makeRepo(root, 'seed2');
    git(seed, 'checkout', '-b', 'pr-source');
    await fs.writeFile(path.join(seed, 'pr-change.txt'), 'from the PR\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-m', 'pr change');
    const prHeadOid = git(seed, 'rev-parse', 'HEAD');
    const originPath = path.join(root, 'origin.git');
    git(root, 'init', '--bare', originPath);
    git(seed, 'push', originPath, 'main', 'HEAD:refs/pull/7/head');
    git(repoPath, 'remote', 'add', 'origin', originPath);
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });

    // Simulated crash after fetch-branch, before add-worktree: the branch exists,
    // the record says 'started', and the rebuilt runtime has no overlay.
    git(repoPath, 'fetch', 'origin', 'refs/pull/7/head:refs/heads/pr/7/fix');
    const worktreePath = path.join(root, 'replayed-wt');
    const gitSetup = {
      fetchBranch: { remote: 'origin', sourceRef: 'refs/pull/7/head' },
      upstream: { remote: 'origin', mergeRef: 'refs/pull/7/head' },
      breadcrumb: { prUrl: 'https://github.com/acme/repo/pull/7' },
      followRef: true,
    };
    const store = new WorkspaceRecordStore(handle);
    store.insert({
      id: 'ws-replayed',
      kind: 'worktree',
      path: worktreePath,
      parentId: 'ws-repo',
      origin: 'registered',
      gitAdminName: null,
      observedStatus: 'missing',
      creation: { branch: 'pr/7/fix', baseRef: null, requestedPath: worktreePath, gitSetup },
      lastCreateOutcome: { status: 'started', at: 9_000 },
      lifecycle: null,
      lastRemovalAttempt: null,
      git: null,
      lastActivatedAt: null,
      createdAt: 9_000,
      updatedAt: 9_000,
      lastObservedAt: 9_000,
    });
    rebuildRuntime();

    const replayed = await wire.client.createWorktree({
      workspaceId: 'ws-replayed',
      repositoryId: 'ws-repo',
      branch: 'pr/7/fix',
      path: worktreePath,
      preservePatterns: [],
      gitSetup,
    });
    expect(replayed).toMatchObject({
      success: true,
      data: { observedStatus: 'present', lastCreateOutcome: { status: 'succeeded' } },
    });
    if (!replayed.success) throw new Error('expected success');
    // The fetched branch was reused untouched; configure-branch still applied.
    expect(git(repoPath, 'rev-parse', 'refs/heads/pr/7/fix')).toBe(prHeadOid);
    expect(git(repoPath, 'config', 'branch.pr/7/fix.remote')).toBe('origin');
    expect(git(repoPath, 'config', 'branch.pr/7/fix.emdash-pr-url')).toBe(
      'https://github.com/acme/repo/pull/7'
    );
    expect(lifecycleStep(replayed.data, 'fetch-branch')).toMatchObject({ status: 'skipped' });
    expect(lifecycleStep(replayed.data, 'configure-branch')).toMatchObject({
      status: 'succeeded',
    });
  });

  /**
   * Holds `git worktree add` in its post-checkout hook, as on a large repository, until
   * `release`; every checkout appends a line to the log. The hook also gives up once the
   * test root is removed, so a failing test never leaves git running.
   */
  async function holdCheckouts(repoPath: string) {
    const gate = path.join(root, 'checkout-gate');
    const log = path.join(root, 'checkouts.log');
    await fs.writeFile(
      path.join(repoPath, '.git', 'hooks', 'post-checkout'),
      `#!/bin/sh\necho checkout >> '${log}'\n` +
        `while [ ! -f '${gate}' ] && [ -d '${root}' ]; do sleep 0.05; done\n`,
      { mode: 0o755 }
    );
    return {
      checkouts: () => fs.readFile(log, 'utf8'),
      release: () => fs.writeFile(gate, ''),
    };
  }

  const slowWorktree = () => ({
    workspaceId: 'ws-slow',
    repositoryId: 'ws-repo',
    branch: 'feature/slow',
    baseRef: 'main',
    path: path.join(root, 'slow-wt'),
    preservePatterns: [],
  });

  it('a duplicate createWorktree joins the creation still in flight', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const hold = await holdCheckouts(repoPath);
    const input = slowWorktree();
    const admissions = vi.spyOn(runtime, 'createWorktree');

    const first = wire.client.createWorktree(input);
    await eventually(async () => expect(await hold.checkouts()).toBe('checkout\n'));
    // A desktop that restarted mid-create replays the same request.
    const duplicate = wire.client.createWorktree(input);
    await eventually(async () => expect(admissions).toHaveBeenCalledTimes(2));
    // Admission is FIFO on the writer queue: once this settles, the duplicate was admitted.
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    await hold.release();

    const [created, joined] = await Promise.all([first, duplicate]);
    expect(created).toMatchObject({
      success: true,
      data: { observedStatus: 'present', lastCreateOutcome: { status: 'succeeded' } },
    });
    expect(joined).toEqual(created);
    expect(await hold.checkouts()).toBe('checkout\n');
    // Settled runs leave nothing in flight: a later replay is the completed no-op.
    const replay = await wire.client.createWorktree(input);
    expect(replay).toMatchObject({ success: true, data: { id: 'ws-slow' } });
    expect(await hold.checkouts()).toBe('checkout\n');
  }, 15_000);

  it('a creation requested after its record was removed mid-run waits for that run', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const hold = await holdCheckouts(repoPath);
    const input = slowWorktree();
    const settled: string[] = [];

    const first = wire.client.createWorktree(input).finally(() => settled.push('first'));
    await eventually(async () => expect(await hold.checkouts()).toBe('checkout\n'));
    // Remove and re-provision while the first run is still in `git worktree add`.
    expect(await wire.client.deleteWorkspace({ workspaceId: 'ws-slow' })).toMatchObject({
      success: true,
    });
    const second = wire.client.createWorktree(input).finally(() => settled.push('second'));
    await Promise.race([second, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    expect(settled).toEqual([]);
    await hold.release();

    // The first run lost its record; the second starts only once it has settled.
    expect(await first).toMatchObject({
      success: false,
      error: { type: 'stage-failed', stage: 'finalize' },
    });
    expect(await second).toMatchObject({
      success: true,
      data: { observedStatus: 'present', lastCreateOutcome: { status: 'succeeded' } },
    });
    expect(settled).toEqual(['first', 'second']);
    // Nothing stays in flight: a replay is the completed no-op.
    expect(await wire.client.createWorktree(input)).toMatchObject({ success: true });
  }, 15_000);

  it('fs events refresh observations for an active workspace without an explicit refresh', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-live', path: repoPath });

    const watchService = createWatchService({ backend: nativeWatchBackend() });
    const scheduler = new WorkspaceScanScheduler({
      watcher: watchService,
      execute: (request) => runtime.scanner.executeScanRequest(request),
      listTargets: () => runtime.scanTargets(),
      isActive: (id) => runtime.isWorkspaceActive(id),
      debounceMs: 25,
      pollIntervalMs: 60 * 60_000,
    });
    runtime.setOnRecordsChanged(() => scheduler.syncWatches());
    await scheduler.start();
    try {
      await wire.client.activateWorkspace({ workspaceId: 'ws-live' });
      await fs.writeFile(path.join(repoPath, 'untracked.txt'), 'a\nb\n');
      await eventually(async () => {
        const records = await listRecords();
        expect(records['ws-live']?.git).toMatchObject({
          dirty: true,
          diffStats: { added: 2, deleted: 0 },
        });
      });
    } finally {
      await scheduler.dispose();
      await watchService.dispose();
    }
  }, 15_000);

  it('registry state survives a runtime rebuild over the same store', async () => {
    const repoPath = await makeRepo(root, 'repo');
    await wire.client.createWorkspace({ workspaceId: 'ws-1', path: repoPath });

    // Simulated daemon restart: new runtime over the same durable store.
    rebuildRuntime();

    const records = await listRecords();
    expect(records['ws-1']).toMatchObject({ id: 'ws-1', kind: 'repository', path: repoPath });
  });

  describe('createWorkspace on an already registered path', () => {
    /** Runs `work` and returns the live-model updates it published. */
    async function recordUpdatesDuring(work: () => Promise<void>): Promise<LiveUpdate[]> {
      const lease = runtime.recordsHost.acquireState(undefined, 'list');
      const source = await lease.ready();
      const updates: LiveUpdate[] = [];
      const unsubscribe = await source.subscribe((update) => updates.push(update));
      try {
        await work();
        return updates;
      } finally {
        unsubscribe();
        await lease.release();
      }
    }

    async function register(workspaceId: string, workspacePath: string) {
      const result = await wire.client.createWorkspace({ workspaceId, path: workspacePath });
      if (!result.success) throw new Error(`createWorkspace failed: ${result.error.type}`);
      return result.data;
    }

    const worktreeInput = (repositoryId: string, name: string) => ({
      workspaceId: `ws-${name}`,
      repositoryId,
      branch: name,
      baseRef: 'main',
      path: path.join(root, name),
      preservePatterns: [],
    });

    it.each([
      ['the same id', 'ws-back'],
      ['a new id', 'ws-other-desktop'],
    ])('restores a recreated workspace registered again under %s', async (_label, secondId) => {
      const repoPath = await makeRepo(root, 'repo');
      const original = await register('ws-back', repoPath);
      await wire.client.activateWorkspace({ workspaceId: 'ws-back' });
      const activated = (await listRecords())['ws-back']!;

      await fs.rm(repoPath, { recursive: true });
      await wire.client.refresh({});
      expect((await listRecords())['ws-back']).toMatchObject({
        observedStatus: 'missing',
        config: null,
      });
      expect(await wire.client.activateWorkspace({ workspaceId: 'ws-back' })).toMatchObject({
        error: { type: 'workspace-missing' },
      });

      await makeRepo(root, 'repo');
      await fs.writeFile(
        path.join(repoPath, '.emdash.json'),
        JSON.stringify({ preservePatterns: ['.env'], scripts: { setup: 'echo again' } })
      );
      await clock.advanceBy(1_000);
      const watched: string[][] = [];
      runtime.setOnRecordsChanged(() =>
        watched.push(
          runtime
            .scanTargets()
            .filter((target) => target.observedStatus === 'present')
            .map((target) => target.id)
        )
      );

      const again = await register(secondId, repoPath);
      expect(again).toMatchObject({
        id: 'ws-back',
        kind: 'repository',
        observedStatus: 'present',
        git: null,
        origin: original.origin,
        createdAt: original.createdAt,
        lastActivatedAt: activated.lastActivatedAt,
        updatedAt: 11_000,
        lastObservedAt: 11_000,
        config: { scripts: { setup: true }, preservePatterns: ['.env'], parseError: false },
      });
      expect(Object.keys(await listRecords())).toEqual(['ws-back']);
      expect((await listRecords())['ws-back']).toEqual(again);
      expect(watched.at(-1)).toEqual(['ws-back']);

      expect(await wire.client.refreshProjectConfig({ workspaceId: 'ws-back' })).toMatchObject({
        success: true,
        data: { teamConfig: { status: 'pending', commands: { setup: 'echo again' } } },
      });
      await approveCurrentTeamConfig(wire.client, 'ws-back');
      expect(await wire.client.activateWorkspace({ workspaceId: 'ws-back' })).toMatchObject({
        success: true,
      });
      expect(await wire.client.cleanArtifacts({ workspaceId: 'ws-back' })).toEqual({
        success: true,
        data: undefined,
      });
    });

    it('attaches the Git watch again without waiting for the polling floor', async () => {
      const repoPath = await makeRepo(root, 'repo');
      await register('ws-watched', repoPath);
      const watchService = createWatchService({ backend: nativeWatchBackend() });
      const scheduler = new WorkspaceScanScheduler({
        watcher: watchService,
        execute: (request) => runtime.scanner.executeScanRequest(request),
        listTargets: () => runtime.scanTargets(),
        isActive: (id) => runtime.isWorkspaceActive(id),
        debounceMs: 25,
        pollIntervalMs: 60 * 60_000,
      });
      runtime.setOnRecordsChanged(() => scheduler.syncWatches());
      await scheduler.start();
      try {
        await fs.rm(repoPath, { recursive: true });
        await eventually(async () => {
          await wire.client.refresh({});
          expect((await listRecords())['ws-watched']?.observedStatus).toBe('missing');
        });
        await makeRepo(root, 'repo');
        await register('ws-watched', repoPath);
        await eventually(async () => {
          expect((await listRecords())['ws-watched']?.git).toMatchObject({ branch: 'main' });
        });
        git(repoPath, 'checkout', '-b', 'after-return');
        await eventually(async () => {
          expect((await listRecords())['ws-watched']?.git).toMatchObject({
            branch: 'after-return',
          });
        });
      } finally {
        await scheduler.dispose();
        await watchService.dispose();
      }
    }, 30_000);

    it('turns a directory into a repository after git init', async () => {
      const directory = path.join(root, 'project');
      await fs.mkdir(directory);
      await fs.writeFile(
        path.join(directory, '.emdash.json'),
        JSON.stringify({ preservePatterns: ['.env'] })
      );
      expect(await register('ws-project', directory)).toMatchObject({ kind: 'directory' });
      await wire.client.patchPersonalProjectConfig({
        workspaceId: 'ws-project',
        patch: { scripts: { setup: 'personal setup' } },
      });

      await makeRepo(root, 'project');
      expect(await wire.client.createWorktree(worktreeInput('ws-project', 'early'))).toMatchObject({
        error: { type: 'repository-not-found' },
      });
      expect(await register('ws-project', directory)).toMatchObject({
        id: 'ws-project',
        kind: 'repository',
        observedStatus: 'present',
        config: { preservePatterns: ['.env'] },
      });

      expect(await wire.client.createWorktree(worktreeInput('ws-project', 'task'))).toMatchObject({
        success: true,
        data: { kind: 'worktree', parentId: 'ws-project', observedStatus: 'present' },
      });
      expect(await wire.client.getProjectConfig({ workspaceId: 'ws-task' })).toMatchObject({
        success: true,
        data: {
          repositoryId: 'ws-project',
          resolved: { setup: { value: 'personal setup', from: 'personal' } },
        },
      });
    });

    it('turns a repository into a directory and drops its Git observations', async () => {
      const repoPath = await makeRepo(root, 'repo');
      await register('ws-repo', repoPath);
      await wire.client.refresh({});
      expect((await listRecords())['ws-repo']?.git).toMatchObject({ branch: 'main' });

      await fs.rm(path.join(repoPath, '.git'), { recursive: true });
      const again = await register('ws-repo', repoPath);
      expect(again).toMatchObject({
        kind: 'directory',
        parentId: null,
        gitAdminName: null,
        observedStatus: 'present',
        git: null,
      });
      expect((await listRecords())['ws-repo']).toEqual(again);
    });

    it('moves a worktree replaced by its own repository to its own project config', async () => {
      const repoPath = await makeRepo(root, 'repo');
      await register('ws-repo', repoPath);
      const worktreePath = await makeWorktree(repoPath, root, 'checkout');
      expect(await register('ws-checkout', worktreePath)).toMatchObject({
        kind: 'worktree',
        parentId: 'ws-repo',
        gitAdminName: 'checkout',
      });
      const { scope, current } = pinProjectConfig('ws-checkout');
      try {
        await current.refresh();
        expect(snapshot(current).value?.repositoryId).toBe('ws-repo');

        git(repoPath, 'worktree', 'remove', '--force', worktreePath);
        await makeRepo(root, 'checkout');
        expect(await register('ws-checkout', worktreePath)).toMatchObject({
          kind: 'repository',
          parentId: null,
          gitAdminName: null,
        });
        await eventually(() => {
          expect(snapshot(current).value?.repositoryId).toBe('ws-checkout');
        });
      } finally {
        await scope.dispose();
      }
    });

    it('restores a missing parent repository when a child worktree is registered', async () => {
      const repoPath = await makeRepo(root, 'repo');
      const worktreePath = await makeWorktree(repoPath, root, 'child');
      await register('ws-repo', repoPath);
      const awayPath = path.join(root, 'unmounted');
      await fs.rename(repoPath, awayPath);
      await wire.client.refresh({ workspaceId: 'ws-repo' });
      expect((await listRecords())['ws-repo']).toMatchObject({ observedStatus: 'missing' });

      await fs.rename(awayPath, repoPath);
      await fs.writeFile(
        path.join(repoPath, '.emdash.json'),
        JSON.stringify({ preservePatterns: ['.env'] })
      );
      expect(await register('ws-child', worktreePath)).toMatchObject({
        kind: 'worktree',
        parentId: 'ws-repo',
        config: { preservePatterns: ['.env'] },
      });
      expect((await listRecords())['ws-repo']).toMatchObject({
        kind: 'repository',
        observedStatus: 'present',
        config: { preservePatterns: ['.env'] },
      });
    });

    it('turns a directory parent into a repository when a child worktree is registered', async () => {
      const directory = path.join(root, 'project');
      await fs.mkdir(directory);
      await register('ws-project', directory);
      await makeRepo(root, 'project');
      const worktreePath = await makeWorktree(directory, root, 'child');

      expect(await register('ws-child', worktreePath)).toMatchObject({ parentId: 'ws-project' });
      expect((await listRecords())['ws-project']).toMatchObject({
        kind: 'repository',
        observedStatus: 'present',
      });
      expect(await wire.client.createWorktree(worktreeInput('ws-project', 'task'))).toMatchObject({
        success: true,
      });
    });

    it.each(['bare repository', 'checkout with a bare .git'])(
      'keeps a %s that owns worktrees registered as a repository',
      async (layout) => {
        const source = await makeRepo(root, 'source');
        const owner = path.join(root, 'owner');
        const gitDir = layout === 'bare repository' ? owner : path.join(owner, '.git');
        git(root, 'clone', '--bare', source, gitDir);
        const worktreePath = path.join(root, 'linked');
        git(gitDir, 'worktree', 'add', worktreePath, '-b', 'linked');
        const parentId = (await register('ws-linked', worktreePath)).parentId!;

        const before = (await listRecords())[parentId];
        expect(before).toMatchObject({ kind: 'repository', path: owner });
        await clock.advanceBy(1_000);
        expect(await register('ws-owner', owner)).toEqual(before);
        expect(await wire.client.createWorktree(worktreeInput(parentId, 'task'))).toMatchObject({
          success: true,
        });
      }
    );

    it('reports a broken .git without changing the record', async () => {
      const repoPath = await makeRepo(root, 'repo');
      await register('ws-repo', repoPath);
      await wire.client.refresh({});
      const before = (await listRecords())['ws-repo'];
      await fs.writeFile(path.join(repoPath, '.git', 'config'), '[broken\n');
      await clock.advanceBy(1_000);

      const updates = await recordUpdatesDuring(async () => {
        for (const workspaceId of ['ws-repo', 'ws-other-desktop']) {
          await expect(
            wire.client.createWorkspace({ workspaceId, path: repoPath })
          ).resolves.toMatchObject({
            success: false,
            error: { type: 'inspect-failed', path: repoPath },
          });
        }
      });
      expect(updates).toEqual([]);
      expect((await listRecords())['ws-repo']).toEqual(before);
    });

    it('leaves a worktree creation still in flight alone', async () => {
      const repoPath = await makeRepo(root, 'repo');
      await register('ws-repo', repoPath);
      const hold = await holdCheckouts(repoPath);
      const input = slowWorktree();
      const creation = wire.client.createWorktree(input);
      await eventually(async () => expect(await hold.checkouts()).toBe('checkout\n'));

      const before = (await listRecords())['ws-slow'];
      expect(before).toMatchObject({
        observedStatus: 'missing',
        lastCreateOutcome: { status: 'started' },
      });
      await clock.advanceBy(1_000);
      const updates = await recordUpdatesDuring(async () => {
        expect(await register('ws-slow', input.path)).toEqual(before);
        expect(await register('ws-other-desktop', input.path)).toEqual(before);
      });
      expect(updates).toEqual([]);

      await hold.release();
      expect(await creation).toMatchObject({
        success: true,
        data: {
          kind: 'worktree',
          parentId: 'ws-repo',
          observedStatus: 'present',
          lastCreateOutcome: { status: 'succeeded' },
        },
      });
    }, 15_000);

    it('keeps an unfinished worktree creation retryable after its path held a plain directory', async () => {
      const repoPath = await makeRepo(root, 'repo');
      await register('ws-repo', repoPath);
      const input = { ...worktreeInput('ws-repo', 'retried'), baseRef: 'not-there-yet' };
      expect(await wire.client.createWorktree(input)).toMatchObject({
        error: { type: 'stage-failed' },
      });
      await fs.mkdir(input.path);

      expect(await register('ws-retried', input.path)).toMatchObject({
        kind: 'worktree',
        parentId: 'ws-repo',
        observedStatus: 'present',
        lastCreateOutcome: { status: 'failed' },
      });
      git(repoPath, 'branch', 'not-there-yet');
      await fs.rmdir(input.path);
      expect(await wire.client.createWorktree(input)).toMatchObject({
        success: true,
        data: { kind: 'worktree', lastCreateOutcome: { status: 'succeeded' } },
      });
    });

    it('replays an unchanged registration without writing or publishing', async () => {
      const repoPath = await makeRepo(root, 'repo');
      await register('ws-repo', repoPath);
      const worktreePath = await makeWorktree(repoPath, root, 'child');
      await register('ws-child', worktreePath);
      const directory = path.join(root, 'plain');
      await fs.mkdir(directory);
      await register('ws-plain', directory);
      await wire.client.refresh({});
      const settleScans = vi.spyOn(runtime.scanner, 'executeScanRequest');
      expect(await wire.client.createWorktree(worktreeInput('ws-repo', 'made'))).toMatchObject({
        success: true,
      });
      await eventually(async () => {
        const steps = (await listRecords())['ws-made']?.runtime?.lifecycle ?? [];
        expect(steps.some((step) => step.status === 'running' || step.status === 'pending')).toBe(
          false
        );
      });
      await Promise.all(settleScans.mock.results.map((scan) => scan.value));

      const before = await listRecords();
      const storeWrites = vi.spyOn(WorkspaceRecordStore.prototype, 'update');
      await clock.advanceBy(1_000);
      const updates = await recordUpdatesDuring(async () => {
        for (const [id, record] of Object.entries(before)) {
          expect(await register(id, record.path)).toEqual(record);
          expect(await register('ws-other-desktop', record.path)).toEqual(record);
        }
      });
      expect(updates).toEqual([]);
      expect(storeWrites).not.toHaveBeenCalled();
      expect(await listRecords()).toEqual(before);
    });

    it('is not undone by a scan that saw the directory missing earlier', async () => {
      let reachedVanished!: () => void;
      const vanishing = new Promise<void>((resolve) => (reachedVanished = resolve));
      let landVanished!: () => void;
      const gate = new Promise<void>((resolve) => (landVanished = resolve));
      rebuildRuntime({
        createScanner: (landing, deps) =>
          new RegistryScanner(
            {
              ...landing,
              vanished: async (id, now) => {
                reachedVanished();
                await gate;
                await landing.vanished(id, now);
              },
            },
            deps
          ),
      });
      const directory = path.join(root, 'flapping');
      await fs.mkdir(directory);
      await register('ws-flapping', directory);

      await fs.rm(directory, { recursive: true });
      const scan = wire.client.refresh({});
      await vanishing;
      await fs.mkdir(directory);
      await register('ws-flapping', directory);
      landVanished();
      await scan;

      expect((await listRecords())['ws-flapping']).toMatchObject({
        observedStatus: 'present',
        config: { parseError: false },
      });
    });

    describe('a created worktree', () => {
      /** Creates a worktree and waits until its background steps and their scans are done. */
      async function createSettled(repositoryId: string, name: string, extra = {}) {
        const settleScans = vi.spyOn(runtime.scanner, 'executeScanRequest');
        const created = await wire.client.createWorktree({
          ...worktreeInput(repositoryId, name),
          ...extra,
        });
        if (!created.success) throw new Error(`createWorktree failed: ${created.error.type}`);
        await eventually(async () => {
          const steps = (await listRecords())[`ws-${name}`]?.lifecycle?.steps ?? [];
          expect(steps.length).toBeGreaterThan(0);
          expect(steps.filter((step) => /pending|running/.test(step.status))).toEqual([]);
          expect(settleScans).toHaveBeenCalled();
        });
        await Promise.all(settleScans.mock.results.map((scan) => scan.value));
        settleScans.mockRestore();
        return (await listRecords())[`ws-${name}`]!;
      }

      const withoutCreation = { creation: null, lastCreateOutcome: null, lifecycle: null };

      it.each([undefined, 'repo-b-wt'])(
        'replaced by one of another repository deletes only the branch named by the caller (%s)',
        async (named) => {
          const repoA = await makeRepo(root, 'repo-a');
          const repoB = await makeRepo(root, 'repo-b');
          await register('ws-a', repoA);
          await register('ws-b', repoB);
          const worktree = await createSettled('ws-a', 'shared-name');
          git(repoA, 'worktree', 'remove', '--force', worktree.path);
          git(repoB, 'branch', 'shared-name');
          git(repoB, 'worktree', 'add', '-b', 'repo-b-wt', worktree.path);

          expect(await register(worktree.id, worktree.path)).toMatchObject({
            kind: 'worktree',
            parentId: 'ws-b',
            ...withoutCreation,
          });
          expect((await listRecords())[worktree.id]).toMatchObject(withoutCreation);

          expect(
            await wire.client.deleteWorktree({
              workspaceId: worktree.id,
              deleteBranch: true,
              ...(named === undefined ? {} : { branch: named }),
            })
          ).toEqual({ success: true, data: undefined });
          expect(await exists(worktree.path)).toBe(false);
          expect(git(repoB, 'branch', '--format=%(refname:short)').split('\n')).toEqual(
            named === undefined ? ['main', 'repo-b-wt', 'shared-name'] : ['main', 'shared-name']
          );
          expect(git(repoA, 'branch', '--list', 'shared-name')).not.toBe('');
        }
      );

      it.each(['registration', 'scan'])(
        'replaced by another of the same repository keeps the old branch (seen by a %s first)',
        async (first) => {
          const repoPath = await makeRepo(root, 'repo');
          await register('ws-repo', repoPath);
          // Takes the admin name 'task', so the created worktree gets another one.
          const elsewhere = path.join(root, 'elsewhere', 'task');
          git(repoPath, 'worktree', 'add', '-b', 'other', elsewhere);
          const worktree = await createSettled('ws-repo', 'task');
          expect(worktree.gitAdminName).not.toBe('task');
          git(repoPath, 'worktree', 'remove', '--force', elsewhere);
          git(repoPath, 'worktree', 'remove', '--force', worktree.path);
          git(repoPath, 'worktree', 'add', '-b', 'replacement', worktree.path);

          if (first === 'scan') await wire.client.refresh({ workspaceId: worktree.id });
          expect(await register(worktree.id, worktree.path)).toMatchObject({
            kind: 'worktree',
            parentId: 'ws-repo',
            gitAdminName: 'task',
            ...withoutCreation,
          });
          expect(
            await wire.client.deleteWorktree({ workspaceId: worktree.id, deleteBranch: true })
          ).toEqual({ success: true, data: undefined });
          expect(git(repoPath, 'branch', '--list', 'task')).not.toBe('');
          expect(git(repoPath, 'branch', '--list', 'replacement')).not.toBe('');
        }
      );

      it.each(['repository', 'directory'] as const)(
        'replaced by a standalone %s loses its creation details',
        async (kind) => {
          const repoPath = await makeRepo(root, 'repo');
          await register('ws-repo', repoPath);
          const worktree = await createSettled('ws-repo', 'task');
          git(repoPath, 'worktree', 'remove', '--force', worktree.path);
          if (kind === 'repository') await makeRepo(root, 'task');
          else await fs.mkdir(worktree.path);

          const again = await register(worktree.id, worktree.path);
          expect(again).toMatchObject({ kind, parentId: null, ...withoutCreation });
          expect((await listRecords())[worktree.id]).toEqual(again);
        }
      );

      it('keeps its creation details when it was only missing for a while', async () => {
        const repoPath = await makeRepo(root, 'repo');
        await register('ws-repo', repoPath);
        const worktree = await createSettled('ws-repo', 'task');
        const awayPath = path.join(root, 'unmounted');
        await fs.rename(worktree.path, awayPath);
        await wire.client.refresh({});
        expect((await listRecords())[worktree.id]).toMatchObject({ observedStatus: 'missing' });
        await fs.rename(awayPath, worktree.path);

        expect(await register(worktree.id, worktree.path)).toMatchObject({
          kind: 'worktree',
          parentId: 'ws-repo',
          observedStatus: 'present',
          creation: worktree.creation,
          lastCreateOutcome: worktree.lastCreateOutcome,
          lifecycle: worktree.lifecycle,
        });
        expect(
          await wire.client.deleteWorktree({ workspaceId: worktree.id, deleteBranch: true })
        ).toEqual({ success: true, data: undefined });
        expect(git(repoPath, 'branch', '--list', 'task')).toBe('');
      });

      describe('that is untrusted', () => {
        let markers: string;
        let scriptsRuntime: ScriptsRuntime;
        let scriptsWire: TestWire<typeof scriptsContract>;

        const restart = () => rebuildRuntime({ scripts: scriptsWire.client });

        beforeEach(async () => {
          markers = path.join(root, 'markers');
          await fs.mkdir(markers);
          scriptsRuntime = new ScriptsRuntime({
            spawner: new ChildProcessPtySpawner(),
            userEnv: async () => TEST_USER_ENV,
          });
          scriptsWire = createTestWire(scriptsContract, createScriptsController(scriptsRuntime));
          restart();
        });

        afterEach(() => {
          // Detaches the registry from the scripts runtime before that goes away.
          rebuildRuntime();
          scriptsWire.dispose();
          scriptsRuntime.dispose();
        });

        const markCommand = (name: string) => `echo ran > "${path.join(markers, name)}"`;

        /** Gives a repository approved team scripts and a personal one, all leaving markers. */
        async function configureScripts(repositoryId: string, repoPath: string): Promise<void> {
          await fs.writeFile(
            path.join(repoPath, '.emdash.json'),
            JSON.stringify({
              scripts: {
                prepare: markCommand('prepare'),
                run: markCommand('run'),
                teardown: markCommand('teardown'),
              },
            })
          );
          await wire.client.refreshProjectConfig({ workspaceId: repositoryId });
          await approveCurrentTeamConfig(wire.client, repositoryId);
          const patched = await wire.client.patchPersonalProjectConfig({
            workspaceId: repositoryId,
            patch: { scripts: { setup: markCommand('setup') }, autoRunRun: true },
          });
          expect(patched).toMatchObject({
            success: true,
            data: { teamConfig: { status: 'approved' } },
          });
        }

        async function expectScriptsWithheld(
          workspaceId: string,
          repositoryId: string
        ): Promise<void> {
          const config = await wire.client.getProjectConfig({ workspaceId });
          if (!config.success) throw new Error('getProjectConfig failed');
          expect(config.data.repositoryId).toBe(repositoryId);
          expect(config.data.resolved.autoRunSetup.value).toBe(false);
          const scripts = ['prepare', 'setup', 'run', 'teardown'] as const;
          for (const script of scripts) expect(config.data.resolved[script]).toBeUndefined();

          expect(await wire.client.activateWorkspace({ workspaceId })).toMatchObject({
            success: true,
          });
          for (const script of scripts) {
            expect(
              await wire.client.runScript({ workspaceId, script, provenance: 'manual' })
            ).toMatchObject({ success: false, error: { type: 'script-not-configured' } });
          }
          await wire.client.deactivateWorkspace({ workspaceId });
          expect((await listRecords())[workspaceId]?.lifecycle?.steps ?? []).toEqual([]);
          expect(await fs.readdir(markers)).toEqual([]);
        }

        /** Shows that the same scripts do run in a trusted worktree of the repository. */
        async function expectScriptsRunWhenTrusted(repositoryId: string): Promise<void> {
          const { id: workspaceId } = await createSettled(repositoryId, 'trusted');
          await wire.client.activateWorkspace({ workspaceId });
          await eventually(async () =>
            expect((await fs.readdir(markers)).sort()).toEqual(['prepare', 'run', 'setup'])
          );
        }

        it.each(['registered again', 'moved', 'moved and its old directory recreated'])(
          'stays untrusted when its repository was %s under a new id',
          async (change) => {
            const repoPath = await makeRepo(root, 'repo-a');
            await register('ws-repo', repoPath);
            const worktree = await createSettled('ws-repo', 'task', { untrusted: true });
            let currentPath = repoPath;
            if (change === 'registered again') {
              await wire.client.deleteWorkspace({ workspaceId: 'ws-repo' });
            } else {
              currentPath = path.join(root, 'repo-a-moved');
              await fs.rename(repoPath, currentPath);
              if (change !== 'moved') await fs.mkdir(repoPath);
              git(currentPath, 'worktree', 'repair', worktree.path);
            }
            await register('ws-repo-again', currentPath);
            await configureScripts('ws-repo-again', currentPath);

            expect(await register(worktree.id, worktree.path)).toMatchObject({
              kind: 'worktree',
              parentId: 'ws-repo-again',
              gitAdminName: worktree.gitAdminName,
              ...withoutCreation,
            });
            await expectScriptsWithheld(worktree.id, 'ws-repo-again');
            restart();
            await expectScriptsWithheld(worktree.id, 'ws-repo-again');
            await expectScriptsRunWhenTrusted('ws-repo-again');
          }
        );

        it('replaced after its repository was deleted keeps the branch of the new one', async () => {
          const repoA = await makeRepo(root, 'repo-a');
          await register('ws-a', repoA);
          const worktree = await createSettled('ws-a', 'shared-name', { untrusted: true });
          await fs.rm(worktree.path, { recursive: true });
          await fs.rm(repoA, { recursive: true });
          const repoB = await makeRepo(root, 'repo-b');
          await register('ws-b', repoB);
          await configureScripts('ws-b', repoB);
          git(repoB, 'branch', 'shared-name');
          git(repoB, 'worktree', 'add', '-b', 'repo-b-wt', worktree.path);

          expect(await register(worktree.id, worktree.path)).toMatchObject({
            kind: 'worktree',
            parentId: 'ws-b',
            gitAdminName: worktree.gitAdminName,
            ...withoutCreation,
          });
          await expectScriptsWithheld(worktree.id, 'ws-b');

          expect(
            await wire.client.deleteWorktree({ workspaceId: worktree.id, deleteBranch: true })
          ).toEqual({ success: true, data: undefined });
          expect(await exists(worktree.path)).toBe(false);
          expect(git(repoB, 'branch', '--list', 'shared-name')).not.toBe('');
          expect(await fs.readdir(markers)).toEqual([]);
        });

        it('stays untrusted when a scan finds it replaced', async () => {
          const repoPath = await makeRepo(root, 'repo');
          await register('ws-repo', repoPath);
          await configureScripts('ws-repo', repoPath);
          // Takes the admin name 'task', so the created worktree gets another one.
          const elsewhere = path.join(root, 'elsewhere', 'task');
          git(repoPath, 'worktree', 'add', '-b', 'other', elsewhere);
          const worktree = await createSettled('ws-repo', 'task', { untrusted: true });
          expect(worktree.gitAdminName).not.toBe('task');
          git(repoPath, 'worktree', 'remove', '--force', elsewhere);
          git(repoPath, 'worktree', 'remove', '--force', worktree.path);
          git(repoPath, 'worktree', 'add', '-b', 'replacement', worktree.path);

          await wire.client.refresh({ workspaceId: 'ws-repo' });
          expect((await listRecords())[worktree.id]).toMatchObject({
            gitAdminName: 'task',
            ...withoutCreation,
          });
          await expectScriptsWithheld(worktree.id, 'ws-repo');
          restart();
          await expectScriptsWithheld(worktree.id, 'ws-repo');
        });
      });
    });

    it('keeps the script steps of a directory that becomes a repository', async () => {
      const directory = path.join(root, 'project');
      await fs.mkdir(directory);
      await register('ws-project', directory);
      await wire.client.patchPersonalProjectConfig({
        workspaceId: 'ws-project',
        patch: { scripts: { setup: 'personal setup' } },
      });
      await wire.client.activateWorkspace({ workspaceId: 'ws-project' });
      const { lifecycle } = (await listRecords())['ws-project']!;
      expect(lifecycle?.steps.map((step) => step.id)).toEqual(['setup']);

      await makeRepo(root, 'project');
      expect(await register('ws-project', directory)).toMatchObject({
        kind: 'repository',
        lifecycle,
      });
    });
  });
});
