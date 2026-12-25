import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { err, ok } from '@emdash/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSettingsService } from './project-settings-service';

const sharingMocks = vi.hoisted(() => ({
  resolveTarget: vi.fn(async () => ({
    type: 'project' as const,
    label: 'Project repository',
    path: '/repo',
    configPath: '/repo/.emdash.json',
    sourceWorkspaceId: 'repo-1',
    files: {},
  })),
  write: vi.fn(async () => ({
    success: true as const,
    data: {
      fields: ['scripts.setup'],
      commands: { setup: 'old setup' } as Record<string, string>,
      keptCommands: {} as Record<string, string>,
    },
  })),
  migrate: vi.fn(),
}));

vi.mock('../../../node/settings/sharing/project-settings-target-resolver', () => ({
  resolveAllProjectSettingsTargets: vi.fn(async () => [
    {
      type: 'project',
      label: 'Project repository',
      path: '/repo',
      configPath: '/repo/.emdash.json',
      files: {},
    },
  ]),
  getProjectSettingsWriteTargets: vi.fn((targets) =>
    targets.map(({ files: _files, ...target }: { files: unknown }) => target)
  ),
  resolveProjectSettingsTarget: sharingMocks.resolveTarget,
}));

const registryMocks = vi.hoisted(() => ({
  getLive: vi.fn((): { kind: string } | undefined => ({ kind: 'repository' })),
}));

vi.mock('@core/features/workspaces/api/node/registry', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createWorkspaceRegistry: () => ({ getLive: registryMocks.getLive }),
}));

vi.mock('../../../node/settings/sharing/config-migration', () => ({
  inspectProjectConfigMigrations: vi.fn(async () => []),
  migrateProjectConfigFromProvider: sharingMocks.migrate,
}));

vi.mock('../../../node/settings/sharing/share-project-settings-to-config', () => ({
  shareProjectSettingsToConfig: sharingMocks.write,
}));

function configState() {
  return {
    workspaceId: 'repo-1',
    repositoryId: 'repo-1',
    resolved: {
      preservePatterns: { value: [], from: 'built-in' as const },
      env: {
        value: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
        from: 'personal' as const,
      },
      setup: { value: 'old setup', from: 'personal' as const },
      autoRunSetup: { value: true, from: 'built-in' as const },
      autoRunRun: { value: true, from: 'personal' as const },
    },
    personalConfig: {
      scripts: { setup: 'old setup' },
      env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
      autoRunRun: true,
    },
    sources: {
      preservePatterns: [],
      prepare: [],
      setup: [
        {
          workspaceId: 'repo-1',
          path: '/repo/.emdash.json',
          value: 'team setup',
        },
      ],
      run: [],
      teardown: [],
      shellSetup: [],
    },
    legacyDesktopSettingsMigrated: true,
  };
}

function fixture() {
  const patch = vi.fn(async () => ok(undefined));
  const hostPatch = vi.fn(async () => ok(undefined));
  const patchPersonalProjectConfig = vi.fn(async () => ok(configState()));
  const refreshProjectConfig = vi.fn(async () => ok(configState()));
  const getProjectConfig = vi.fn(async () => ok(configState()));
  const approveTeamConfig = vi.fn(async () => ok(configState()));
  const revokeTeamConfigApproval = vi.fn(async () => ok(configState()));
  const createWorkspace = vi.fn(async () => ok({} as never));
  const configSource = {};
  const projectConfigState = vi.fn(() => ({
    asLiveSource: () => configSource,
  }));
  const isRegistryBackfilled = vi.fn(async () => true);
  const project = {
    projectId: 'project-1',
    repoPath: '/repo',
    host: LOCAL_HOST_REF,
    project: {
      type: 'local' as const,
      id: 'project-1',
      name: 'Project',
      path: '/repo',
      baseRef: 'main',
      repositoryWorkspaceId: 'repo-1',
      createdAt: '2026-08-13T00:00:00.000Z',
      updatedAt: '2026-08-13T00:00:00.000Z',
    },
    settings: {
      setWorktreeRoot: hostPatch,
      getStoredGitSettings: vi.fn(async () => ({
        baseRemote: 'origin',
        pushRemote: 'stale-fork',
        agentGitCredentials: 'none' as const,
        worktreeRoot: '/project/worktrees',
      })),
      getStoredPlacementSettings: vi.fn(async () => ({ tmux: true })),
      getPlacementContext: vi.fn(async () => ({
        hostWorktreeRoot: null,
        builtInWorktreeRoot: '/tmp/worktrees',
        homeDirectory: '/tmp',
        hostTmux: false,
        appDefaultTmux: true,
      })),
    },
    workspaceRegistry: {
      getProjectConfig,
      createWorkspace,
      patchPersonalProjectConfig,
      refreshProjectConfig,
      approveTeamConfig,
      revokeTeamConfigApproval,
      projectConfig: { state: projectConfigState },
    },
  };
  const readDurable = vi.fn(async () =>
    ok({
      integrationAccounts: { stored: {} },
      gitIdentity: {
        stored: {
          baseRemote: 'origin',
          pushRemote: 'stale-fork',
          agentGitCredentials: 'none' as const,
        },
      },
      placement: {
        stored: { worktreeRoot: '/project/worktrees', tmux: true },
      },
    })
  );
  const service = new ProjectSettingsService({
    db: {} as never,
    projects: { requireAttached: () => ok(project as never) },
    workspaceIdentity: {} as never,
    isRegistryBackfilled,
    loadProject: async () => project.project,
    durableSettings: {
      read: readDurable,
      patch,
    },
  });
  return {
    service,
    project,
    isRegistryBackfilled,
    patch,
    hostPatch,
    readDurable,
    patchPersonalProjectConfig,
    refreshProjectConfig,
    approveTeamConfig,
    revokeTeamConfigApproval,
    getProjectConfig,
    createWorkspace,
    projectConfigState,
    configSource,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  registryMocks.getLive.mockReturnValue({ kind: 'repository' });
  sharingMocks.write.mockResolvedValue({
    success: true,
    data: { fields: ['scripts.setup'], commands: { setup: 'old setup' }, keptCommands: {} },
  });
});

describe('ProjectSettingsService personal lifecycle writes', () => {
  it('forwards the project config live source by repository workspace id', async () => {
    const { service, projectConfigState, configSource } = fixture();

    await expect(service.getProjectConfigLiveSource('project-1')).resolves.toBe(configSource);
    expect(projectConfigState).toHaveBeenCalledWith({ workspaceId: 'repo-1' }, 'current');
  });

  it('returns self-contained raw, resolved, source, and write-target snapshots', async () => {
    const { service } = fixture();

    const result = await service.getProjectSettingsPage('project-1');

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.host.kind).toBe('observed');
    if (result.data.host.kind !== 'observed') return;
    const domains = {
      ...result.data.host.value.domains,
      ...result.data.durable,
      placement: {
        ...result.data.host.value.domains.placement,
        ...result.data.durable.placement,
      },
    };
    expect(domains.lifecycle).toMatchObject({
      personal: { scripts: { setup: 'old setup' }, autoRunRun: true },
      team: { scripts: { setup: 'team setup' } },
      resolved: {
        setup: { value: 'old setup', from: 'personal' },
      },
      sources: {
        setup: [
          {
            label: 'Project repository',
            path: '/repo',
            configPath: '/repo/.emdash.json',
            value: 'team setup',
          },
        ],
      },
      writeTargets: [
        {
          type: 'project',
          label: 'Project repository',
          path: '/repo',
          configPath: '/repo/.emdash.json',
        },
      ],
    });
    expect(domains.gitIdentity).toEqual({
      stored: {
        baseRemote: 'origin',
        pushRemote: 'stale-fork',
        agentGitCredentials: 'none',
      },
    });
    expect(domains.environment).toEqual({
      personal: { env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' } },
      resolved: {
        env: {
          value: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
          from: 'personal',
        },
      },
    });
    expect(domains.placement).toMatchObject({
      stored: { worktreeRoot: '/project/worktrees', tmux: true },
      layers: {
        hostWorktreeRoot: null,
        builtInWorktreeRoot: '/tmp/worktrees',
        homeDirectory: '/tmp',
        hostTmux: false,
        appDefaultTmux: true,
      },
      resolved: {
        worktreeRoot: {
          value: '/project/worktrees',
          provenance: { kind: 'set' },
        },
        tmux: {
          value: true,
          provenance: { kind: 'set' },
        },
      },
    });
  });

  it('reports a lost record without recreating the unknown Host identity', async () => {
    const { service, getProjectConfig, createWorkspace, isRegistryBackfilled } = fixture();
    getProjectConfig.mockResolvedValue(
      err({ type: 'workspace-not-found', workspaceId: 'repo-1' }) as never
    );

    const result = await service.getProjectSettingsPage('project-1');

    expect(result).toEqual({
      success: false,
      error: { type: 'workspace-not-found', workspaceId: 'repo-1' },
    });
    expect(isRegistryBackfilled).toHaveBeenCalledWith(LOCAL_HOST_REF);
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(getProjectConfig).toHaveBeenCalledOnce();
  });

  it('keeps the generic error while the Host registry cutover has not completed', async () => {
    const { service, getProjectConfig, isRegistryBackfilled } = fixture();
    getProjectConfig.mockResolvedValue(
      err({ type: 'workspace-not-found', workspaceId: 'repo-1' }) as never
    );
    isRegistryBackfilled.mockResolvedValue(false);

    await expect(service.getProjectSettingsPage('project-1')).resolves.toEqual({
      success: false,
      error: { type: 'error' },
    });
  });

  it('keeps the generic error for a worktree record, whose repository record may be the one missing', async () => {
    const { service, getProjectConfig, isRegistryBackfilled } = fixture();
    getProjectConfig.mockResolvedValue(
      err({ type: 'workspace-not-found', workspaceId: 'repo-1' }) as never
    );
    registryMocks.getLive.mockReturnValue({ kind: 'worktree' });

    await expect(service.getProjectSettingsPage('project-1')).resolves.toEqual({
      success: false,
      error: { type: 'error' },
    });
    expect(isRegistryBackfilled).not.toHaveBeenCalled();
  });

  it('keeps the generic error for a project without a repository workspace id', async () => {
    const { service, project, getProjectConfig } = fixture();
    project.project.repositoryWorkspaceId = null as never;

    await expect(service.getProjectSettingsPage('project-1')).resolves.toEqual({
      success: false,
      error: { type: 'error' },
    });
    expect(getProjectConfig).not.toHaveBeenCalled();
  });

  it('keeps the generic error for other registry failures', async () => {
    const { service, getProjectConfig } = fixture();
    getProjectConfig.mockResolvedValue(err({ type: 'unexpected' }) as never);

    await expect(service.getProjectSettingsPage('project-1')).resolves.toEqual({
      success: false,
      error: { type: 'error' },
    });
  });

  it('reports a lost record from page, share, and migration operations', async () => {
    const operations = [
      (service: ProjectSettingsService) => service.getProjectSettingsPage('project-1'),
      (service: ProjectSettingsService) =>
        service.shareProjectSettingsToConfig('project-1', {
          target: { type: 'project' },
          fields: ['scripts.setup'],
        }),
      (service: ProjectSettingsService) =>
        service.migrateProjectConfig('project-1', {
          providerId: 'codex',
        } as never),
    ];

    for (const operation of operations) {
      const { service, getProjectConfig, createWorkspace } = fixture();
      getProjectConfig.mockResolvedValue(
        err({ type: 'workspace-not-found', workspaceId: 'repo-1' }) as never
      );
      createWorkspace.mockResolvedValue(err({ type: 'path-not-found', path: '/repo' }) as never);

      await expect(operation(service)).resolves.toEqual({
        success: false,
        error: { type: 'workspace-not-found', workspaceId: 'repo-1' },
      });
    }
  });

  it('applies ordinary saves as explicit registry and DB domain patches', async () => {
    const { service, patch, hostPatch, patchPersonalProjectConfig } = fixture();

    const result = await service.updateProjectSettings('project-1', {
      lifecycle: {
        personal: {
          scripts: { setup: 'new setup', run: null },
          autoRunRun: null,
        },
      },
      fileHandling: {
        personal: { preservePatterns: ['personal/**'] },
      },
      environment: {
        personal: { env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' } },
      },
      gitIdentity: {
        stored: { baseRemote: 'origin', agentGitCredentials: 'none' },
      },
      placement: {
        stored: { worktreeRoot: '/tmp/worktrees', tmux: true },
      },
    });

    expect(result.success).toBe(true);
    expect(patchPersonalProjectConfig).toHaveBeenCalledWith({
      workspaceId: 'repo-1',
      patch: {
        scripts: { setup: 'new setup', run: null },
        autoRunRun: null,
        preservePatterns: ['personal/**'],
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
      },
    });
    expect(patch).toHaveBeenCalledWith('project-1', {
      gitIdentity: {
        stored: { baseRemote: 'origin', agentGitCredentials: 'none' },
      },
      placement: { stored: { tmux: true } },
    });
    expect(hostPatch).toHaveBeenCalledWith('/tmp/worktrees');
  });

  it('reset removes only the requested personal fields', async () => {
    const { service, patchPersonalProjectConfig } = fixture();

    const result = await service.updateProjectSettings('project-1', {
      lifecycle: {
        personal: { scripts: { setup: null }, autoRunRun: null },
      },
      fileHandling: {
        personal: { preservePatterns: null },
      },
      environment: {
        personal: { env: null },
      },
    });

    expect(result.success).toBe(true);
    expect(patchPersonalProjectConfig).toHaveBeenCalledWith({
      workspaceId: 'repo-1',
      patch: {
        scripts: { setup: null },
        autoRunRun: null,
        preservePatterns: null,
        env: null,
      },
    });
  });
});

describe('ProjectSettingsService change events', () => {
  const save = {
    gitIdentity: { stored: { baseRemote: 'origin' } },
    environment: { personal: { env: { TOKEN: 'x' } } },
    placement: { stored: { worktreeRoot: '/tmp/worktrees' } },
  };

  function observed() {
    const context = fixture();
    const changed = vi.fn();
    context.service.on('project-settings:changed', changed);
    return { ...context, changed };
  }

  it('emits settings-changed once after a full save', async () => {
    const { service, changed } = observed();

    expect((await service.updateProjectSettings('project-1', save)).success).toBe(true);

    expect(changed).toHaveBeenCalledExactlyOnceWith({ projectId: 'project-1' });
  });

  it('emits settings-changed after a partial save', async () => {
    const { service, changed, patch, hostPatch, patchPersonalProjectConfig } = observed();
    patchPersonalProjectConfig.mockResolvedValueOnce(err({ type: 'io' }) as never);

    await expect(service.updateProjectSettings('project-1', save)).resolves.toEqual(
      err({ type: 'error' })
    );

    expect(patch).toHaveBeenCalledOnce();
    expect(hostPatch).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledExactlyOnceWith({ projectId: 'project-1' });
  });

  it('emits settings-changed when a later write throws', async () => {
    const { service, changed, hostPatch } = observed();
    hostPatch.mockRejectedValueOnce(new Error('connection lost'));

    await expect(service.updateProjectSettings('project-1', save)).rejects.toThrow(
      'connection lost'
    );

    expect(changed).toHaveBeenCalledExactlyOnceWith({ projectId: 'project-1' });
  });

  it('stays quiet when nothing was stored', async () => {
    const { service, changed, patch } = observed();
    patch.mockResolvedValueOnce(err({ type: 'error' }) as never);

    expect((await service.updateProjectSettings('project-1', save)).success).toBe(false);

    expect(changed).not.toHaveBeenCalled();
  });
});

describe('ProjectSettingsService sharing orchestration', () => {
  it('writes, refreshes, then clears exactly the fields that were written', async () => {
    const { service, refreshProjectConfig, patchPersonalProjectConfig } = fixture();

    const result = await service.shareProjectSettingsToConfig('project-1', {
      target: { type: 'project' },
      fields: ['scripts.setup', 'scripts.run'],
    });

    expect(result.success).toBe(true);
    expect(sharingMocks.write).toHaveBeenCalledWith(
      expect.objectContaining({ configPath: '/repo/.emdash.json' }),
      ['scripts.setup', 'scripts.run'],
      configState().personalConfig
    );
    expect(refreshProjectConfig).toHaveBeenCalledWith({ workspaceId: 'repo-1' });
    expect(patchPersonalProjectConfig).toHaveBeenCalledWith({
      workspaceId: 'repo-1',
      patch: { scripts: { setup: null } },
    });
    expect(sharingMocks.write.mock.invocationCallOrder[0]).toBeLessThan(
      refreshProjectConfig.mock.invocationCallOrder[0] ?? 0
    );
    expect(refreshProjectConfig.mock.invocationCallOrder[0]).toBeLessThan(
      patchPersonalProjectConfig.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('does not clear personal fields if the consistency refresh fails', async () => {
    const { service, refreshProjectConfig, patchPersonalProjectConfig } = fixture();
    refreshProjectConfig.mockResolvedValueOnce({
      success: false,
      error: { type: 'error' },
    } as never);

    const result = await service.shareProjectSettingsToConfig('project-1', {
      target: { type: 'project' },
      fields: ['scripts.setup'],
    });

    expect(result).toEqual({
      success: false,
      error: {
        type: 'write-config-failed',
        message:
          'Wrote .emdash.json, but failed to refresh shared project settings. Personal settings were not cleared.',
      },
    });
    expect(patchPersonalProjectConfig).not.toHaveBeenCalled();
  });

  it('keeps personal fields when sharing to a task worktree', async () => {
    const { service, refreshProjectConfig, patchPersonalProjectConfig } = fixture();
    sharingMocks.resolveTarget.mockResolvedValueOnce({
      type: 'task',
      taskId: 'task-1',
      label: 'Task worktree',
      path: '/repo/worktree',
      configPath: '/repo/worktree/.emdash.json',
      sourceWorkspaceId: 'workspace-1',
      files: {},
    } as never);

    const result = await service.shareProjectSettingsToConfig('project-1', {
      target: { type: 'task', taskId: 'task-1' },
      fields: ['scripts.setup'],
    });

    expect(result.success).toBe(true);
    expect(sharingMocks.write).toHaveBeenCalledWith(
      expect.objectContaining({ configPath: '/repo/worktree/.emdash.json' }),
      ['scripts.setup'],
      configState().personalConfig
    );
    expect(refreshProjectConfig).not.toHaveBeenCalled();
    expect(patchPersonalProjectConfig).not.toHaveBeenCalled();
  });
});

describe('ProjectSettingsService team config approval', () => {
  const withTeam = (status: 'pending' | 'approved', commands: Record<string, string>) =>
    ok({ ...configState(), teamConfig: { status, digest: 'on-disk', commands } }) as never;
  const share = (service: ProjectSettingsService) =>
    service.shareProjectSettingsToConfig('project-1', {
      target: { type: 'project' },
      fields: ['scripts.setup'],
    });

  it('approves exactly the commands it shared', async () => {
    const { service, refreshProjectConfig, approveTeamConfig } = fixture();
    refreshProjectConfig.mockResolvedValueOnce(withTeam('pending', { setup: 'old setup' }));

    expect((await share(service)).success).toBe(true);
    expect(approveTeamConfig).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'repo-1',
      digest: 'on-disk',
    });
  });

  it('leaves the config pending when the file is not what it wrote', async () => {
    const { service, refreshProjectConfig, approveTeamConfig } = fixture();
    refreshProjectConfig.mockResolvedValueOnce(withTeam('pending', { setup: 'someone else' }));

    expect((await share(service)).success).toBe(true);
    expect(approveTeamConfig).not.toHaveBeenCalled();
  });

  it('does not approve unreviewed commands that were already in the file', async () => {
    const { service, getProjectConfig, refreshProjectConfig, approveTeamConfig } = fixture();
    const written = { setup: 'old setup', prepare: 'theirs' };
    sharingMocks.write.mockResolvedValue({
      success: true,
      data: {
        fields: ['scripts.setup'],
        commands: written,
        keptCommands: { prepare: 'theirs' },
      },
    });
    getProjectConfig.mockResolvedValue(withTeam('pending', { prepare: 'theirs' }));
    refreshProjectConfig.mockResolvedValue(withTeam('pending', written));
    expect((await share(service)).success).toBe(true);
    expect(approveTeamConfig).not.toHaveBeenCalled();

    // Once they were approved, sharing one more command keeps the approval going.
    getProjectConfig.mockResolvedValue(withTeam('approved', { prepare: 'theirs' }));
    expect((await share(service)).success).toBe(true);
    expect(approveTeamConfig).toHaveBeenCalledOnce();
  });

  it('approves a shared import, and nothing for a failed or personal one', async () => {
    const { service, getProjectConfig, refreshProjectConfig, approveTeamConfig } = fixture();
    getProjectConfig.mockResolvedValue(ok({ ...configState(), personalConfig: {} }) as never);
    refreshProjectConfig.mockResolvedValue(withTeam('pending', { setup: 'npm ci' }));
    const migration = { settings: { scripts: { setup: 'npm ci' } } };
    const migrate = (destination: 'local' | 'shared') =>
      service.migrateProjectConfig('project-1', {
        provider: 'codex',
        destination,
        reviewedCommands: { setup: 'npm ci' },
      });

    sharingMocks.migrate.mockResolvedValueOnce(ok(migration));
    expect((await migrate('local')).success).toBe(true);
    sharingMocks.migrate.mockResolvedValueOnce(err({ type: 'write-config-failed', message: 'x' }));
    expect((await migrate('shared')).success).toBe(false);
    expect(approveTeamConfig).not.toHaveBeenCalled();

    sharingMocks.migrate.mockResolvedValueOnce(ok(migration));
    expect((await migrate('shared')).success).toBe(true);
    expect(approveTeamConfig).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'repo-1',
      digest: 'on-disk',
    });
  });

  it('passes the reviewed digest through and reports a refusal', async () => {
    const { service, approveTeamConfig, revokeTeamConfigApproval } = fixture();
    expect(await service.approveTeamConfig('project-1', 'reviewed')).toEqual(ok(undefined));
    expect(approveTeamConfig).toHaveBeenCalledWith({ workspaceId: 'repo-1', digest: 'reviewed' });

    approveTeamConfig.mockResolvedValueOnce(
      err({ type: 'team-config-changed', message: 'changed' }) as never
    );
    expect(await service.approveTeamConfig('project-1', 'stale')).toEqual(
      err({ type: 'team-config-approval-failed', message: 'changed' })
    );
    expect(await service.revokeTeamConfigApproval('project-1')).toEqual(ok(undefined));
    expect(revokeTeamConfigApproval).toHaveBeenCalledWith({ workspaceId: 'repo-1' });
  });
});

describe('ProjectSettingsService offline authority boundaries', () => {
  it('loads durable settings while effective attachment is unavailable', async () => {
    const unavailable = {
      type: 'host-unavailable' as const,
      host: { type: 'remote' as const, id: 'ssh-private-id' },
      reason: 'offline' as const,
      message: 'Host is offline',
    };
    const loadProject = vi.fn(async () => ({
      type: 'ssh' as const,
      id: 'project-1',
      name: 'Project',
      path: '/repo',
      baseRef: 'main',
      connectionId: 'ssh-private-id',
      repositoryWorkspaceId: 'repo-1',
      createdAt: '2026-08-13T00:00:00.000Z',
      updatedAt: '2026-08-13T00:00:00.000Z',
    }));
    const readDurable = vi.fn(async () =>
      ok({
        gitIdentity: {
          stored: {
            baseRemote: 'origin',
          },
        },
        integrationAccounts: { stored: { github: { kind: 'none' as const } } },
        placement: { stored: { tmux: true } },
      })
    );
    const requireAttached = vi.fn(() => err(unavailable));
    const service = new ProjectSettingsService({
      db: {} as never,
      projects: { requireAttached },
      workspaceIdentity: {} as never,
      loadProject,
      durableSettings: {
        read: readDurable,
        patch: vi.fn(),
      },
    } as never);

    await expect(service.getProjectSettingsPage('project-1')).resolves.toEqual(
      ok({
        durable: {
          gitIdentity: {
            stored: {
              baseRemote: 'origin',
            },
          },
          integrationAccounts: { stored: { github: { kind: 'none' } } },
          placement: { stored: { tmux: true } },
        },
        host: { kind: 'never-observed' },
      })
    );
    expect(loadProject).toHaveBeenCalledWith('project-1');
    expect(readDurable).toHaveBeenCalledWith('project-1');
    expect(requireAttached).toHaveBeenCalledWith('project-1');
  });

  it('preserves the typed attachment race for Host-backed writes', async () => {
    const unavailable = {
      type: 'attachment-unavailable' as const,
      host: { type: 'local' as const },
      phase: 'waiting' as const,
    };
    const service = new ProjectSettingsService({
      db: {} as never,
      projects: { requireAttached: vi.fn(() => err(unavailable)) },
      workspaceIdentity: {} as never,
      loadProject: vi.fn(async () => ({
        type: 'local',
        id: 'project-1',
        name: 'Project',
        path: '/repo',
        baseRef: 'main',
        repositoryWorkspaceId: 'repo-1',
        createdAt: '2026-08-13T00:00:00.000Z',
        updatedAt: '2026-08-13T00:00:00.000Z',
      })),
      durableSettings: {
        read: vi.fn(async () =>
          ok({
            gitIdentity: { stored: {} },
            placement: { stored: {} },
          })
        ),
        patch: vi.fn(async () => ok()),
      },
    } as never);

    await expect(
      service.shareProjectSettingsToConfig('project-1', {
        target: { type: 'project' },
        fields: ['scripts.setup'],
      })
    ).resolves.toEqual(err(unavailable));
  });
});
