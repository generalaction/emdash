import { inspect } from 'node:util';
import { ok } from '@emdash/shared';
import { log } from '@emdash/shared/logger';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projects } from '@core/services/app-db/node/schema';
import { DesktopProjectSettingsAuthority } from './durable-project-settings';
import { migrateProjectSettingsOnAttachment } from './migrations/migrate-project-settings-on-attachment';
import { ProjectSettingsRepository } from './project-settings-storage';
import { DbProjectSettingsProvider } from './providers/db-project-settings-provider';

class Provider extends DbProjectSettingsProvider {
  constructor(storage: ProjectSettingsRepository) {
    super('p', '/repo', null, undefined, (root, name) => `${root}/${name}`, { storage });
  }
  protected async placementContext() {
    return {
      builtInWorktreeRoot: '/worktrees',
      hostWorktreeRoot: null,
      homeDirectory: '/',
      hostTmux: null,
      appDefaultTmux: false,
    };
  }
  protected async validateWorktreeDirectory(value: string | undefined) {
    return ok(value);
  }
  protected async normalizeStoredWorktreeDirectory(value: string) {
    return ok(value);
  }
}

// The second row is valid JSON with one bad field: the other settings are still recoverable.
describe.each(['{"TOKEN":hunter2}', '{"baseRemote":42,"pushRemote":"hunter2"}'])(
  'an unreadable project settings row (%s)',
  (corrupt) => {
    let fixture: Awaited<ReturnType<typeof openFixture>>;
    let storage: ProjectSettingsRepository;
    let authority: DesktopProjectSettingsAuthority;
    let provider: Provider;

    beforeEach(async () => {
      fixture = await openFixture('empty');
      await fixture.db.insert(projects).values({ id: 'p', name: 'Project' });
      storage = new ProjectSettingsRepository(fixture.db);
      authority = new DesktopProjectSettingsAuthority(storage);
      provider = new Provider(storage);
      await storage.insertIfMissing('p', {
        baseProjectSettingsJson: corrupt,
        shareableProjectSettingsJson: '{}',
        legacyConfigMigratedAt: '2026-01-01T00:00:00.000Z',
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      fixture.close();
    });

    const storedJson = async () => (await storage.get('p'))!.baseProjectSettingsJson;

    it('reads as empty settings and stays as it is', async () => {
      await expect(authority.read('p')).resolves.toEqual(
        ok({
          gitIdentity: { stored: {} },
          integrationAccounts: { stored: {} },
          placement: { stored: {} },
        })
      );
      await expect(provider.getStoredGitSettings()).resolves.toEqual({});
      await expect(provider.resolveTmux()).resolves.toMatchObject({ value: false });
      // Attaching the project runs these two.
      await expect(provider.readLegacyLifecycleSettings()).resolves.toEqual({});
      await provider.finalizeLegacyLifecycleSettings();

      expect(await storedJson()).toBe(corrupt);
    });

    it('survives the attachment of a project that was never migrated', async () => {
      await storage.mutate('p', () => ({ legacyConfigMigratedAt: null }));

      await migrateProjectSettingsOnAttachment({ repositoryWorkspaceId: 'repo' }, provider, {
        getProjectConfig: async () => ok({ legacyDesktopSettingsMigrated: true }),
        importLegacyLifecycleSettings: vi.fn(),
      } as never);

      expect(await storedJson()).toBe(corrupt);
      expect((await storage.get('p'))!.legacyConfigMigratedAt).toBeNull();
    });

    it('is logged and then replaced by a save', async () => {
      const logged = vi.spyOn(log, 'error').mockImplementation(() => {});

      const saved = await authority.patch('p', {
        gitIdentity: { stored: { baseRemote: 'upstream' } },
      });

      expect(saved.success).toBe(true);
      expect(JSON.parse(await storedJson())).toEqual({ baseRemote: 'upstream' });
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        'Replacing an unreadable project settings row',
        { projectId: 'p', length: corrupt.length }
      );
    });

    it('never has its content logged', async () => {
      const levels = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
        vi.spyOn(log, level).mockImplementation(() => {})
      );
      await storage.mutate('p', () => ({ legacyConfigMigratedAt: null }));

      await authority.read('p');
      await provider.migrateAncientConfig();
      await provider.readLegacyLifecycleSettings();
      await provider.finalizeLegacyLifecycleSettings();
      await authority.patch('p', { gitIdentity: { stored: { baseRemote: 'upstream' } } });
      await storage.mutate('p', () => ({ baseProjectSettingsJson: corrupt }));
      await provider.setWorktreeRoot('/new');

      const logged = inspect(
        levels.flatMap((level) => level.mock.calls),
        { depth: null }
      );
      expect(logged).toContain('Replacing an unreadable project settings row');
      expect(logged).toContain('Failed to parse base project settings');
      expect(logged).not.toContain('hunter2');
    });

    it('is logged and then replaced by a worktree root save', async () => {
      const logged = vi.spyOn(log, 'error').mockImplementation(() => {});

      expect((await provider.setWorktreeRoot('/new')).success).toBe(true);

      expect(JSON.parse(await storedJson())).toEqual({ worktreeRoot: '/new' });
      expect(logged).toHaveBeenCalledOnce();
    });
  }
);
