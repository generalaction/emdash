import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { remote, snapshot } from '@emdash/wire/state';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_HOST_REF } from '#primitives/host/api';
import { hostFileRef, parseAbsolute } from '#primitives/path/api';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- proves unattended automation runs go through the same gate
import { createSessionPortFromDependencies } from '#runtimes/automations/node/ports/session-start';
// oxlint-disable-next-line emdash/core-module-boundaries -- contract tests wire a real scripts runtime behind the registry, mirroring host composition
import { scriptsContract } from '#runtimes/scripts/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { createScriptsController } from '#runtimes/scripts/node/api/controller';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { ScriptsRuntime } from '#runtimes/scripts/node/runtime';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { ChildProcessPtySpawner } from '#runtimes/scripts/node/script-test-support';
import { workspaceRegistryContract } from '#runtimes/workspace-registry/api';
import {
  workspaceRegistryStore,
  type WorkspaceRegistryDb,
} from '#runtimes/workspace-registry/node/persistence/store';
import { TEAM_CONFIG_PENDING_MESSAGE } from '#runtimes/workspace-registry/node/project-config';
import { WorkspaceRegistryRuntime } from '#runtimes/workspace-registry/node/runtime';
import { WorkspaceScanScheduler } from '#runtimes/workspace-registry/node/scan/scheduler';
import { approveCurrentTeamConfig } from '#runtimes/workspace-registry/node/team-config-test-support';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import { createWorkspaceRegistryController } from './controller';

const TEST_USER_ENV = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
);

// Team commands run only after the commands in the project root's `.emdash.json` were approved
// on this host. Markers are written outside the workspaces, so "nothing ran" is read from disk.

async function eventually(assertion: () => Promise<void>, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

describe('team config approval', () => {
  let root: string;
  let markers: string;
  let handle: TempStoreHandle<WorkspaceRegistryDb>;
  let scriptsRuntime: ScriptsRuntime;
  let scriptsWire: TestWire<typeof scriptsContract>;
  let runtime: WorkspaceRegistryRuntime;
  let wire: TestWire<typeof workspaceRegistryContract>;

  function startRegistry(): void {
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      scripts: scriptsWire.client,
      getHostSettings: async () => ({ shellSetup: 'export FROM=host' }),
    });
    wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));
  }

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-approval-')));
    markers = path.join(root, 'markers');
    await fs.mkdir(markers);
    handle = await workspaceRegistryStore.openTemp();
    scriptsRuntime = new ScriptsRuntime({
      spawner: new ChildProcessPtySpawner(),
      userEnv: async () => TEST_USER_ENV,
    });
    scriptsWire = createTestWire(scriptsContract, createScriptsController(scriptsRuntime));
    startRegistry();
  });

  afterEach(async () => {
    wire.dispose();
    runtime.dispose();
    scriptsWire.dispose();
    scriptsRuntime.dispose();
    handle.close();
    // A background file copy may still be finishing in a worktree.
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  /** A config whose every command records that it ran. */
  function markingConfig(suffix = '') {
    const mark = (name: string) => `echo "$FROM" >> '${markers}/${name}${suffix}'`;
    return {
      preservePatterns: ['.env.sample'],
      shellSetup: `${mark('shell')}; export FROM=team`,
      scripts: {
        prepare: mark('prepare'),
        setup: mark('setup'),
        run: mark('run'),
        teardown: mark('teardown'),
      },
    };
  }

  const ran = async () => (await fs.readdir(markers)).sort();
  const configPath = (dir: string) => path.join(dir, '.emdash.json');

  async function makeProject(
    config: unknown,
    kind: 'repository' | 'directory' = 'repository'
  ): Promise<string> {
    const dir = path.join(root, 'project');
    await fs.mkdir(dir);
    await fs.writeFile(configPath(dir), JSON.stringify(config));
    if (kind === 'repository') {
      await fs.writeFile(path.join(dir, '.gitignore'), '.env.sample\n');
      git(dir, 'init', '--quiet', '--initial-branch=main');
      git(dir, 'add', '.');
      git(dir, 'commit', '--quiet', '-m', 'initial');
      await fs.writeFile(path.join(dir, '.env.sample'), 'SAMPLE=1\n');
    }
    const created = await wire.client.createWorkspace({ workspaceId: 'root', path: dir });
    expect(created).toMatchObject({ success: true, data: { kind } });
    return dir;
  }

  async function makeWorktree(workspaceId: string, untrusted?: boolean): Promise<string> {
    const target = path.join(root, workspaceId);
    const created = await wire.client.createWorktree({
      workspaceId,
      repositoryId: 'root',
      path: target,
      branch: workspaceId,
      baseRef: 'main',
      preservePatterns: [],
      ...(untrusted === undefined ? {} : { untrusted }),
    });
    expect(created.success).toBe(true);
    return target;
  }

  async function steps(workspaceId: string) {
    const records = remote(workspaceRegistryContract.records, wire.client.records);
    const list = records(undefined).states.list;
    try {
      await list.refresh();
      return snapshot(list).value?.[workspaceId]?.runtime?.lifecycle ?? [];
    } finally {
      await records.dispose();
    }
  }

  async function config(workspaceId = 'root') {
    const result = await wire.client.getProjectConfig({ workspaceId });
    if (!result.success) throw new Error(result.error.type);
    return result.data;
  }

  async function digest(): Promise<string> {
    return (await config()).teamConfig!.digest!;
  }

  const enableAutoRun = () =>
    wire.client.patchPersonalProjectConfig({ workspaceId: 'root', patch: { autoRunRun: true } });

  it('runs nothing from a worktree until approval, and says so, but still copies files', async () => {
    await makeProject(markingConfig());
    await enableAutoRun();
    const worktree = await makeWorktree('wt');

    expect((await wire.client.activateWorkspace({ workspaceId: 'wt' })).success).toBe(true);
    for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
      expect(
        await wire.client.runScript({ workspaceId: 'wt', script, provenance: 'manual' })
      ).toEqual({
        success: false,
        error: { type: 'script-not-configured', message: TEAM_CONFIG_PENDING_MESSAGE },
      });
    }
    await eventually(async () => {
      await expect(fs.readFile(path.join(worktree, '.env.sample'), 'utf8')).resolves.toBe(
        'SAMPLE=1\n'
      );
    });
    expect((await wire.client.deactivateWorkspace({ workspaceId: 'wt' })).success).toBe(true);
    await eventually(async () => {
      const recorded = await steps('wt');
      for (const id of ['prepare', 'setup', 'run', 'teardown']) {
        expect(recorded).toContainEqual(
          expect.objectContaining({ id, status: 'skipped', message: TEAM_CONFIG_PENDING_MESSAGE })
        );
      }
    });
    expect(await ran()).toEqual([]);

    // The Host default takes the place of the team value; it never falls through.
    expect((await config('wt')).resolved.shellSetup).toEqual({
      value: 'export FROM=host',
      from: 'host-default',
    });

    // Deleting must not run the teardown either.
    expect(
      (await wire.client.deleteWorktree({ workspaceId: 'wt', deleteBranch: false })).success
    ).toBe(true);
    expect(await ran()).toEqual([]);
  });

  it.each(['repository', 'directory'] as const)(
    'gates and then runs commands for a task in a %s root itself',
    async (kind) => {
      await makeProject(markingConfig(), kind);
      await enableAutoRun();
      await wire.client.activateWorkspace({ workspaceId: 'root' });
      await wire.client.deactivateWorkspace({ workspaceId: 'root' });
      expect(await ran()).toEqual([]);
      expect((await config()).resolved.shellSetup?.from).toBe('host-default');

      const approved = await approveCurrentTeamConfig(wire.client, 'root');
      expect(approved.teamConfig?.status).toBe('approved');
      expect(approved.resolved.shellSetup?.from).toBe('team');
      await wire.client.activateWorkspace({ workspaceId: 'root' });
      await eventually(async () => {
        expect(await ran()).toEqual(['prepare', 'run', 'setup', 'shell']);
      });
      await wire.client.deactivateWorkspace({ workspaceId: 'root' });
      expect(await ran()).toEqual(['prepare', 'run', 'setup', 'shell', 'teardown']);
      await expect(fs.readFile(path.join(markers, 'prepare'), 'utf8')).resolves.toBe('team\n');
    }
  );

  it('runs personal scripts, without the team shell setup, while approval is pending', async () => {
    await makeProject(markingConfig());
    await wire.client.patchPersonalProjectConfig({
      workspaceId: 'root',
      patch: { scripts: { prepare: `echo "$FROM" > '${markers}/mine'` } },
    });
    await wire.client.activateWorkspace({ workspaceId: 'root' });
    expect(await ran()).toEqual(['mine']);
    await expect(fs.readFile(path.join(markers, 'mine'), 'utf8')).resolves.toBe('host\n');
  });

  it('does not run commands for an unattended automation until approval', async () => {
    const dir = await makeProject(markingConfig());
    const cwd = parseAbsolute(dir);
    if (!cwd.success) throw new Error('unexpected path');
    const startSession = vi.fn(async () => ok({ sessionId: 'session' }));
    const port = createSessionPortFromDependencies({
      workspaceRegistry: wire.client,
      acp: { startSession } as never,
      tui: {} as never,
      conversationIndex: { create: async () => ok({ created: true }) } as never,
    });
    const start = () =>
      port.start({
        conversationId: 'automation',
        cwd: hostFileRef(LOCAL_HOST_REF, cwd.data),
        agent: { type: 'acp', start: { providerId: 'claude', initialQueue: [], options: {} } },
        fallbackTitle: 'Nightly',
        signal: new AbortController().signal,
      });

    expect((await start()).success).toBe(true);
    expect(startSession).toHaveBeenCalledOnce();
    expect(await ran()).toEqual([]);
    await eventually(async () => {
      expect(await steps('root')).toContainEqual(
        expect.objectContaining({ id: 'prepare', status: 'skipped' })
      );
    });

    await wire.client.deactivateWorkspace({ workspaceId: 'root' });
    await approveCurrentTeamConfig(wire.client, 'root');
    expect((await start()).success).toBe(true);
    expect(await ran()).toContain('prepare');
  });

  it('asks again after the commands change on disk, and not after other edits', async () => {
    const dir = await makeProject(markingConfig());
    await approveCurrentTeamConfig(wire.client, 'root');

    await fs.writeFile(
      configPath(dir),
      JSON.stringify({ ...markingConfig(), preservePatterns: ['other'], unknown: 1 }, null, 4)
    );
    await wire.client.refresh({ workspaceId: 'root' });
    expect((await config()).teamConfig?.status).toBe('approved');
    expect((await config()).resolved.preservePatterns.value).toEqual(['other']);

    await fs.writeFile(configPath(dir), JSON.stringify(markingConfig('-edited')));
    await wire.client.refresh({ workspaceId: 'root' });
    expect((await config()).teamConfig).toMatchObject({
      status: 'pending',
      commands: { prepare: markingConfig('-edited').scripts.prepare },
    });
    await wire.client.activateWorkspace({ workspaceId: 'root' });
    await wire.client.deactivateWorkspace({ workspaceId: 'root' });
    expect(await ran()).toEqual([]);

    // Going back to the approved text needs no second approval.
    await fs.writeFile(configPath(dir), JSON.stringify(markingConfig()));
    await wire.client.refresh({ workspaceId: 'root' });
    expect((await config()).teamConfig?.status).toBe('approved');
  });

  it('asks again as soon as the config watch reports an edit of the idle root', async () => {
    const dir = await makeProject(markingConfig());
    await makeWorktree('wt');
    await approveCurrentTeamConfig(wire.client, 'root');
    const scheduler = new WorkspaceScanScheduler({
      watcher: null,
      execute: async () => {},
      listTargets: () => runtime.scanTargets(),
      isActive: () => false,
      onConfigFileChange: (id) => void runtime.rereadConfigFile(id),
    });
    await scheduler.start();
    try {
      await fs.writeFile(configPath(dir), JSON.stringify(markingConfig('-edited')));
      await eventually(async () => {
        expect((await config('wt')).teamConfig?.status).toBe('pending');
      });
    } finally {
      await scheduler.dispose();
    }
    await wire.client.activateWorkspace({ workspaceId: 'wt' });
    expect(await ran()).toEqual([]);
  });

  it('refuses a digest that no longer matches the file, even before a scan sees the edit', async () => {
    const dir = await makeProject(markingConfig());
    const reviewed = await digest();
    await fs.writeFile(configPath(dir), JSON.stringify(markingConfig('-swapped')));

    expect(
      await wire.client.approveTeamConfig({ workspaceId: 'root', digest: reviewed })
    ).toMatchObject({ success: false, error: { type: 'team-config-changed' } });
    // The refusal also publishes what is on disk now, for the next review.
    expect((await config()).teamConfig).toMatchObject({
      status: 'pending',
      commands: { prepare: markingConfig('-swapped').scripts.prepare },
    });
    expect(
      await wire.client.approveTeamConfig({ workspaceId: 'root', digest: 'nonsense' })
    ).toMatchObject({ success: false, error: { type: 'team-config-changed' } });
    await fs.rm(configPath(dir));
    expect(
      await wire.client.approveTeamConfig({ workspaceId: 'root', digest: reviewed })
    ).toMatchObject({ success: false, error: { type: 'team-config-changed' } });
  });

  it('refuses to approve a file it cannot read or parse, whatever is still cached', async () => {
    const dir = await makeProject(markingConfig());
    const reviewed = await digest();

    // Unreadable: the live model keeps the last good value, which must not be approved.
    await fs.rm(configPath(dir));
    await fs.mkdir(configPath(dir));
    expect(
      await wire.client.approveTeamConfig({ workspaceId: 'root', digest: reviewed })
    ).toMatchObject({ success: false, error: { type: 'team-config-unreadable' } });
    expect((await config()).teamConfig).toMatchObject({ status: 'pending', digest: reviewed });

    await fs.rmdir(configPath(dir));
    await fs.writeFile(configPath(dir), '{ "scripts": ');
    expect(
      await wire.client.approveTeamConfig({ workspaceId: 'root', digest: reviewed })
    ).toMatchObject({ success: false, error: { type: 'team-config-unreadable' } });

    await fs.writeFile(configPath(dir), JSON.stringify(markingConfig()));
    await wire.client.refresh({ workspaceId: 'root' });
    expect((await config()).teamConfig?.status).toBe('pending');
    expect(
      await wire.client.approveTeamConfig({ workspaceId: 'missing', digest: reviewed })
    ).toMatchObject({ success: false, error: { type: 'workspace-not-found' } });
  });

  it('applies approval and revocation to every workspace of the project and keeps it on restart', async () => {
    await makeProject(markingConfig());
    await makeWorktree('wt');
    const configs = remote(workspaceRegistryContract.projectConfig, wire.client.projectConfig);
    const live = configs({ workspaceId: 'wt' }).states.current;
    await live.refresh();
    try {
      // Approved through the worktree: the record belongs to the project root.
      const approved = await wire.client.approveTeamConfig({
        workspaceId: 'wt',
        digest: await digest(),
      });
      expect(approved).toMatchObject({ success: true, data: { workspaceId: 'wt' } });
      expect(snapshot(live).value?.teamConfig?.status).toBe('approved');
    } finally {
      await configs.dispose();
    }
    await wire.client.patchPersonalProjectConfig({
      workspaceId: 'root',
      patch: { scripts: { run: 'mine' } },
    });

    wire.dispose();
    runtime.dispose();
    startRegistry();
    expect((await config('wt')).teamConfig?.status).toBe('approved');

    const revoked = await wire.client.revokeTeamConfigApproval({ workspaceId: 'root' });
    expect(revoked).toMatchObject({ success: true, data: { teamConfig: { status: 'pending' } } });
    expect((await config('wt')).resolved.setup).toBeUndefined();
    expect((await config('wt')).resolved.run).toEqual({ value: 'mine', from: 'personal' });
    await wire.client.activateWorkspace({ workspaceId: 'wt' });
    expect(await ran()).toEqual([]);
  });

  it('never runs commands in an untrusted worktree, and does not blame approval for it', async () => {
    await makeProject(markingConfig());
    await makeWorktree('fork', true);
    const activateFork = async () => {
      await wire.client.activateWorkspace({ workspaceId: 'fork' });
      const manual = await wire.client.runScript({
        workspaceId: 'fork',
        script: 'setup',
        provenance: 'manual',
      });
      expect(manual).toMatchObject({ success: false, error: { type: 'script-not-configured' } });
      expect(JSON.stringify(manual)).not.toContain(TEAM_CONFIG_PENDING_MESSAGE);
      await wire.client.deactivateWorkspace({ workspaceId: 'fork' });
      expect((await steps('fork')).map((step) => step.id)).not.toContain('prepare');
      expect(await ran()).toEqual([]);
    };
    await activateFork();
    await approveCurrentTeamConfig(wire.client, 'root');
    await activateFork();
  });

  it('needs no approval for a config with only blank commands', async () => {
    await makeProject({
      preservePatterns: ['.env.sample'],
      shellSetup: '',
      scripts: { prepare: '', setup: ' ', run: '', teardown: '' },
    });
    expect((await config()).teamConfig).toEqual({ status: 'none', digest: null, commands: {} });
    expect((await wire.client.activateWorkspace({ workspaceId: 'root' })).success).toBe(true);
    expect(await steps('root')).toEqual([]);
  });

  it('cannot be approved through the legacy settings import', async () => {
    await makeProject(markingConfig());
    await wire.client.importLegacyLifecycleSettings({
      workspaceId: 'root',
      settings: { approvedTeamConfigDigest: await digest() } as never,
    });
    expect((await config()).teamConfig?.status).toBe('pending');
  });
});
