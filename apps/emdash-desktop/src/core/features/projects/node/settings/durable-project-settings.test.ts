import { describe, expect, it, vi } from 'vitest';
import { DesktopProjectSettingsAuthority } from './durable-project-settings';
import type { ProjectSettingsStorage, StoredProjectSettings } from './project-settings-storage';

describe('DesktopProjectSettingsAuthority', () => {
  it('normalizes an ancient account pin before applying a different provider patch', async () => {
    const row: StoredProjectSettings = {
      baseProjectSettingsJson: JSON.stringify({ githubAccountId: 'github.com:42' }),
      shareableProjectSettingsJson: '{}',
      legacyConfigMigratedAt: null,
    };
    const authority = new DesktopProjectSettingsAuthority({
      get: vi.fn(async () => row),
      insertIfMissing: vi.fn(),
      mutate: vi.fn(async (_id, patch) => {
        Object.assign(row, patch(row));
        return row;
      }),
    });
    await expect(authority.read('project-1')).resolves.toMatchObject({
      success: true,
      data: {
        gitIdentity: { stored: {} },
        integrationAccounts: {
          stored: { github: { kind: 'account', accountId: 'github.com:42' } },
        },
      },
    });
    await authority.patch('project-1', {
      integrationAccounts: { stored: { jira: { kind: 'none' } } },
    });
    expect(JSON.parse(row.baseProjectSettingsJson)).toEqual({
      integrationAccounts: {
        github: { kind: 'account', accountId: 'github.com:42' },
        jira: { kind: 'none' },
      },
    });
  });

  it('reads and patches desktop-owned settings without a Project Provider', async () => {
    const row: StoredProjectSettings = {
      baseProjectSettingsJson: JSON.stringify({
        worktreeRoot: '/tmp/worktrees',
        baseRemote: 'origin',
        tmux: true,
      }),
      shareableProjectSettingsJson: '{}',
      legacyConfigMigratedAt: null,
    };
    const storage: ProjectSettingsStorage = {
      get: vi.fn(async () => row),
      insertIfMissing: vi.fn(),
      mutate: vi.fn(async (_projectId, patch) => {
        Object.assign(row, patch(row));
        return row;
      }),
    };
    const authority = new DesktopProjectSettingsAuthority(storage);

    await expect(authority.read('project-1')).resolves.toMatchObject({
      success: true,
      data: {
        gitIdentity: { stored: { baseRemote: 'origin' } },
        placement: { stored: { worktreeRoot: '/tmp/worktrees', tmux: true } },
      },
    });

    await expect(
      authority.patch('project-1', {
        gitIdentity: { stored: { pushRemote: 'fork', baseRemote: null } },
        placement: { stored: { tmux: false } },
      })
    ).resolves.toEqual({ success: true, data: undefined });

    expect(JSON.parse(row.baseProjectSettingsJson)).toMatchObject({
      worktreeRoot: '/tmp/worktrees',
      pushRemote: 'fork',
      tmux: false,
    });
    expect(JSON.parse(row.baseProjectSettingsJson)).not.toHaveProperty('baseRemote');
  });

  it('stores per-provider issue filters, clearing one saved blank', async () => {
    const row: StoredProjectSettings = {
      baseProjectSettingsJson: JSON.stringify({ issueFilters: { jira: 'project = WEB' } }),
      shareableProjectSettingsJson: '{}',
      legacyConfigMigratedAt: null,
    };
    const storage: ProjectSettingsStorage = {
      get: vi.fn(async () => row),
      insertIfMissing: vi.fn(),
      mutate: vi.fn(async (_projectId, patch) => {
        Object.assign(row, patch(row));
        return row;
      }),
    };
    const authority = new DesktopProjectSettingsAuthority(storage);

    await authority.patch('project-1', {
      issueFilters: { stored: { jira: '  "Epic Link" = WEB-123  ', youtrack: 'for: me' } },
    });
    await expect(authority.read('project-1')).resolves.toMatchObject({
      success: true,
      data: {
        issueFilters: { stored: { jira: '"Epic Link" = WEB-123', youtrack: 'for: me' } },
      },
    });

    await authority.patch('project-1', { issueFilters: { stored: { jira: '', youtrack: null } } });
    expect(JSON.parse(row.baseProjectSettingsJson)).not.toHaveProperty('issueFilters');
  });

  it('preserves lifecycle migration sources during a durable patch', async () => {
    const shareable = JSON.stringify({
      preservePatterns: ['.env.local'],
      scripts: { setup: 'pnpm install' },
    });
    const row: StoredProjectSettings = {
      baseProjectSettingsJson: JSON.stringify({
        baseRemote: 'origin',
        autoRunSetupScriptOnTaskCreation: false,
        autoRunRunScriptOnTaskCreation: true,
      }),
      shareableProjectSettingsJson: shareable,
      legacyConfigMigratedAt: null,
    };
    const storage: ProjectSettingsStorage = {
      get: vi.fn(async () => row),
      insertIfMissing: vi.fn(),
      mutate: vi.fn(async (_projectId, patch) => {
        Object.assign(row, patch(row));
        return row;
      }),
    };
    const authority = new DesktopProjectSettingsAuthority(storage);

    await authority.patch('project-1', {
      gitIdentity: { stored: { pushRemote: 'fork' } },
    });

    expect(JSON.parse(row.baseProjectSettingsJson)).toEqual({
      baseRemote: 'origin',
      pushRemote: 'fork',
      autoRunSetupScriptOnTaskCreation: false,
      autoRunRunScriptOnTaskCreation: true,
    });
    expect(row.shareableProjectSettingsJson).toBe(shareable);
  });

  it('stores an empty branch prefix override and clears it with a tombstone', async () => {
    const row: StoredProjectSettings = {
      baseProjectSettingsJson: '{}',
      shareableProjectSettingsJson: '{}',
      legacyConfigMigratedAt: null,
    };
    const authority = new DesktopProjectSettingsAuthority({
      get: vi.fn(async () => row),
      insertIfMissing: vi.fn(),
      mutate: vi.fn(async (_projectId, patch) => {
        Object.assign(row, patch(row));
        return row;
      }),
    });

    await authority.patch('project-1', { gitIdentity: { stored: { branchPrefix: '' } } });

    expect(JSON.parse(row.baseProjectSettingsJson)).toEqual({ branchPrefix: '' });
    await expect(authority.read('project-1')).resolves.toMatchObject({
      success: true,
      data: { gitIdentity: { stored: { branchPrefix: '' } } },
    });

    await authority.patch('project-1', { gitIdentity: { stored: { branchPrefix: null } } });

    expect(JSON.parse(row.baseProjectSettingsJson)).toEqual({});
  });

  it('normalizes the branch prefix override when it is written', async () => {
    const row: StoredProjectSettings = {
      baseProjectSettingsJson: '{}',
      shareableProjectSettingsJson: '{}',
      legacyConfigMigratedAt: null,
    };
    const authority = new DesktopProjectSettingsAuthority({
      get: vi.fn(async () => row),
      insertIfMissing: vi.fn(),
      mutate: vi.fn(async (_projectId, patch) => {
        Object.assign(row, patch(row));
        return row;
      }),
    });

    await authority.patch('project-1', { gitIdentity: { stored: { branchPrefix: ' /team/ ' } } });
    expect(JSON.parse(row.baseProjectSettingsJson)).toEqual({ branchPrefix: 'team' });

    await authority.patch('project-1', { gitIdentity: { stored: { branchPrefix: '//' } } });
    expect(JSON.parse(row.baseProjectSettingsJson)).toEqual({ branchPrefix: '' });
  });

  it.each([
    ['an un-normalized override', { branchPrefix: ' /kenny/ ' }, 'kenny'],
    ['an override that normalizes to empty', { branchPrefix: ' // ' }, ''],
    ['an empty override', { branchPrefix: '' }, ''],
    ['no override', {}, undefined],
  ])('normalizes %s when it is read', async (_, stored, expected) => {
    const authority = new DesktopProjectSettingsAuthority({
      get: vi.fn(async () => ({
        baseProjectSettingsJson: JSON.stringify(stored),
        shareableProjectSettingsJson: '{}',
        legacyConfigMigratedAt: null,
      })),
      insertIfMissing: vi.fn(),
      mutate: vi.fn(),
    });

    const result = await authority.read('project-1');

    expect(result.success).toBe(true);
    if (!result.success) return;
    const git = result.data.gitIdentity.stored;
    expect(Object.hasOwn(git, 'branchPrefix')).toBe(expected !== undefined);
    expect(git.branchPrefix).toBe(expected);
  });
});
