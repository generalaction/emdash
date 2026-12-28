import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { POSIX_PATH_PROFILE, WIN32_PATH_PROFILE } from '#primitives/path/api';
import type { WorkspaceCreation } from '../../api/schemas';
import { serializeCreationPayload } from './payload-codecs';
import { WorkspaceRecordStore, type DurableWorkspaceRecord } from './record-store';
import { workspaceRecords } from './schema';
import { workspaceRegistryStore } from './store';

function repositoryRecord(): DurableWorkspaceRecord {
  return {
    id: 'repo-1',
    kind: 'repository',
    path: path.resolve('/tmp/repo-1'),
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
  };
}

function worktreeRecord(
  id: string,
  creation: Partial<WorkspaceCreation> | null
): DurableWorkspaceRecord {
  const worktreePath = path.resolve('/tmp', id);
  return {
    ...repositoryRecord(),
    id,
    kind: 'worktree',
    path: worktreePath,
    parentId: 'repo-1',
    gitAdminName: id,
    creation: creation && { branch: id, baseRef: 'main', requestedPath: worktreePath, ...creation },
  };
}

describe('workspace registry settings persistence', () => {
  it('applies the fresh personal-config migration and round-trips its versioned payload', async () => {
    const handle = await workspaceRegistryStore.openTemp();
    try {
      const columns = handle.connection.native
        .prepare('PRAGMA table_info(workspace_records)')
        .all() as Array<{ name: string }>;
      const columnNames = columns.map(({ name }) => name);
      expect(columnNames).toContain('personal_config');
      expect(columnNames).toContain('legacy_desktop_settings_migrated');
      expect(columnNames).not.toContain('config_overlay');

      const records = new WorkspaceRecordStore(handle);
      records.insert(repositoryRecord());
      records.updatePersonalConfig('repo-1', {
        preservePatterns: [],
        scripts: { setup: 'pnpm install' },
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
        autoRunSetup: false,
      });

      const row = handle.connection.native
        .prepare(
          'SELECT personal_config, legacy_desktop_settings_migrated FROM workspace_records WHERE id = ?'
        )
        .get('repo-1') as {
        personal_config: string;
        legacy_desktop_settings_migrated: number;
      };
      expect(JSON.parse(row.personal_config)).toEqual({
        version: '2',
        value: {
          preservePatterns: [],
          scripts: { setup: 'pnpm install' },
          env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
          autoRunSetup: false,
        },
      });
      expect(row.legacy_desktop_settings_migrated).toBe(0);
      expect(records.getPersonalConfig('repo-1')).toEqual({
        preservePatterns: [],
        scripts: { setup: 'pnpm install' },
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
        autoRunSetup: false,
      });
    } finally {
      handle.close();
    }
  });

  it('marks an untrusted creation on insert and keeps the mark on ordinary updates', async () => {
    const handle = await workspaceRegistryStore.openTemp();
    try {
      const records = new WorkspaceRecordStore(handle);
      const insert = (id: string, creation: Partial<WorkspaceCreation> | null) => {
        const record = worktreeRecord(id, creation);
        records.insert(record);
        return record;
      };
      const fetchBranch = { remote: 'origin', sourceRef: 'refs/pull/7/head' };
      const fork = insert('fork', { untrusted: true });
      insert('pull', { gitSetup: { fetchBranch } });
      insert('own-pull', { gitSetup: { fetchBranch }, untrusted: false });
      const plain = insert('plain', {});
      insert('adopted', null);
      expect(records.list().map(({ id }) => [id, records.isUntrusted(id)])).toEqual([
        ['fork', true],
        ['pull', true],
        ['own-pull', false],
        ['plain', false],
        ['adopted', false],
      ]);
      expect(records.isUntrusted('does-not-exist')).toBe(false);
      expect(records.get('fork')).not.toHaveProperty('untrusted');

      records.update({ ...fork, creation: null });
      records.update({ ...fork, creation: null }, { markUntrusted: false });
      expect(records.isUntrusted('fork')).toBe(true);
      records.update({ ...plain, updatedAt: 2 });
      expect(records.isUntrusted('plain')).toBe(false);
    } finally {
      handle.close();
    }
  });

  it('marks a row older than the untrusted column in the write that drops its creation', () => {
    const handle = workspaceRegistryStore.openAtMigration(4);
    try {
      const seed = handle.connection.native.prepare(
        `INSERT INTO workspace_records
           (id, kind, path, parent_id, origin, git_admin_name, observed_status, creation,
            created_at, updated_at, last_observed_at)
         VALUES (@id, @kind, @path, @parentId, @origin, @gitAdminName, @observedStatus, @creation,
            @createdAt, @updatedAt, @lastObservedAt)`
      );
      const trusted = worktreeRecord('trusted', {});
      const untrusted = worktreeRecord('untrusted', { untrusted: true });
      for (const record of [trusted, untrusted]) {
        seed.run({ ...record, creation: serializeCreationPayload(record.creation!) });
      }

      handle.migrateToLatest();
      const records = new WorkspaceRecordStore(handle);
      expect(records.list()).toEqual([trusted, untrusted]);
      expect(records.isUntrusted('trusted')).toBe(false);
      expect(records.isUntrusted('untrusted')).toBe(false);

      handle.connection.native.exec(`
        CREATE TABLE writes (id TEXT, creation TEXT, untrusted INTEGER);
        CREATE TRIGGER log_writes AFTER UPDATE ON workspace_records BEGIN
          INSERT INTO writes VALUES (NEW.id, NEW.creation, NEW.untrusted);
        END;
      `);
      records.update({ ...untrusted, creation: null }, { markUntrusted: true });
      records.update({ ...trusted, creation: null }, { markUntrusted: false });
      records.update({ ...untrusted, creation: null, updatedAt: 2 });
      expect(handle.connection.native.prepare('SELECT * FROM writes').all()).toEqual([
        { id: 'untrusted', creation: null, untrusted: 1 },
        { id: 'trusted', creation: null, untrusted: 0 },
        { id: 'untrusted', creation: null, untrusted: 1 },
      ]);
      expect(records.isUntrusted('untrusted')).toBe(true);
      expect(records.isUntrusted('trusted')).toBe(false);
    } finally {
      handle.close();
    }
  });

  it('uses Win32 path identity for lookup and admission while preserving display spelling', async () => {
    const handle = await workspaceRegistryStore.openTemp();
    try {
      const records = new WorkspaceRecordStore(handle, WIN32_PATH_PROFILE);
      records.insert({ ...repositoryRecord(), path: 'C:\\Repo' });

      expect(records.getByPath('c:\\repo')).toMatchObject({ path: 'C:\\Repo' });
      expect(() =>
        records.insert({ ...repositoryRecord(), id: 'repo-2', path: 'c:\\REPO' })
      ).toThrow('path identity collision');
    } finally {
      handle.close();
    }
  });

  it('keeps POSIX path admission case-sensitive', async () => {
    const handle = await workspaceRegistryStore.openTemp();
    try {
      const records = new WorkspaceRecordStore(handle, POSIX_PATH_PROFILE);
      records.insert({ ...repositoryRecord(), path: '/Repo' });
      records.insert({ ...repositoryRecord(), id: 'repo-2', path: '/repo' });

      expect(records.getByPath('/Repo')?.id).toBe('repo-1');
      expect(records.getByPath('/repo')?.id).toBe('repo-2');
    } finally {
      handle.close();
    }
  });

  it('reports existing casing collisions deterministically without deleting records', async () => {
    const handle = await workspaceRegistryStore.openTemp();
    try {
      handle.db
        .insert(workspaceRecords)
        .values([
          recordRow({ ...repositoryRecord(), path: 'C:\\Repo', createdAt: 2 }),
          recordRow({ ...repositoryRecord(), id: 'repo-2', path: 'c:\\repo', createdAt: 1 }),
        ])
        .run();
      const records = new WorkspaceRecordStore(handle, WIN32_PATH_PROFILE);

      expect(records.pathCollisions()).toEqual([
        {
          key: records.pathKey('C:\\Repo'),
          records: [
            expect.objectContaining({ id: 'repo-2', path: 'c:\\repo' }),
            expect.objectContaining({ id: 'repo-1', path: 'C:\\Repo' }),
          ],
        },
      ]);
      expect(records.list()).toHaveLength(2);
    } finally {
      handle.close();
    }
  });

  it('maintains the path index across insert, path move, delete, and collisions without full table scans', async () => {
    const handle = await workspaceRegistryStore.openTemp();
    try {
      handle.db
        .insert(workspaceRecords)
        .values([
          recordRow({ ...repositoryRecord(), id: 'repo-1', path: 'C:\\Alpha', createdAt: 2 }),
          recordRow({ ...repositoryRecord(), id: 'repo-2', path: 'c:\\alpha', createdAt: 1 }),
        ])
        .run();

      const records = new WorkspaceRecordStore(handle, WIN32_PATH_PROFILE);
      const listSpy = vi.spyOn(records, 'list');

      // Lazy index build + deterministic collision ordering
      expect(records.recordsAtPath('C:\\ALPHA').map((record) => record.id)).toEqual([
        'repo-2',
        'repo-1',
      ]);
      expect(records.getByPath('C:\\ALPHA')?.id).toBe('repo-2');

      // Insert after index initialization
      const inserted = { ...repositoryRecord(), id: 'repo-3', path: 'C:\\Beta', createdAt: 3 };
      records.insert(inserted);
      expect(records.getByPath('c:\\beta')?.id).toBe('repo-3');

      // Update with unchanged path keeps index intact
      records.update({ ...inserted, updatedAt: 4 });
      expect(records.getByPath('c:\\beta')?.id).toBe('repo-3');

      // Update moving a record's path unindexes the old path and indexes the new path
      records.update({ ...inserted, path: 'C:\\Gamma', updatedAt: 5 });
      expect(records.getByPath('c:\\beta')).toBeNull();
      expect(records.getByPath('c:\\gamma')?.id).toBe('repo-3');

      // Deleting one colliding record leaves the sibling findable; deleting the last clears the bucket
      const getSpy = vi.spyOn(records, 'get');
      expect(records.delete('repo-2')).toBe(true);
      getSpy.mockClear();
      expect(records.recordsAtPath('c:\\alpha').map((record) => record.id)).toEqual(['repo-1']);
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).toHaveBeenCalledWith('repo-1');

      expect(records.delete('repo-1')).toBe(true);
      getSpy.mockClear();
      expect(records.recordsAtPath('c:\\alpha')).toEqual([]);
      expect(getSpy).not.toHaveBeenCalled();
      expect(records.delete('does-not-exist')).toBe(false);

      // Updating a non-existent record does not add a phantom entry to the path index
      records.update({ ...repositoryRecord(), id: 'ghost-id', path: 'C:\\Ghost', updatedAt: 6 });
      getSpy.mockClear();
      expect(records.recordsAtPath('c:\\ghost')).toEqual([]);
      expect(getSpy).not.toHaveBeenCalled();

      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      handle.close();
    }
  });
});

function recordRow(record: DurableWorkspaceRecord): typeof workspaceRecords.$inferInsert {
  return {
    id: record.id,
    kind: record.kind,
    path: record.path,
    parentId: record.parentId,
    origin: record.origin,
    gitAdminName: record.gitAdminName,
    observedStatus: record.observedStatus,
    creation: null,
    lastCreateOutcome: null,
    background: null,
    lastRemovalAttempt: null,
    scriptOutcomes: null,
    git: null,
    personalConfig: null,
    legacyDesktopSettingsMigrated: false,
    lastActivatedAt: null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastObservedAt: record.lastObservedAt,
  };
}
