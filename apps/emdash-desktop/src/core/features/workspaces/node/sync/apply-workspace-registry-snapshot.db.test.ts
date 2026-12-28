import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceRegistry,
  workspaceRegistryTable,
  type WorkspaceHostIdentity,
} from '@core/features/workspaces/api/node/registry';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import {
  applyWorkspaceRegistrySnapshot,
  WorkspaceIdentityConflictError,
} from './apply-workspace-registry-snapshot';

const LOCAL_HOST = { location: 'local', sshConnectionId: null } as const;

function hostRecord(overrides: Partial<WorkspaceRecord> & { id: string }): WorkspaceRecord {
  return {
    kind: 'worktree',
    path: `/worktrees/${overrides.id}`,
    parentId: 'ws-repo',
    origin: 'registered',
    gitAdminName: overrides.id,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lastRemovalAttempt: null,
    lifecycle: null,
    git: {
      branch: 'feature/x',
      dirty: true,
      diffStats: { added: 12, deleted: 3 },
      ahead: 1,
      behind: 0,
      locked: false,
      prunable: false,
      headOid: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      upstream: {
        remote: 'origin',
        mergeRef: 'refs/heads/feature/x',
        remoteUrl: 'https://example.com/acme/app.git',
      },
      prBreadcrumb: 'https://github.com/acme/app/pull/7',
    },
    lastActivatedAt: null,
    createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
    updatedAt: Date.parse('2026-01-02T00:00:00.000Z'),
    lastObservedAt: Date.parse('2026-01-02T00:00:00.000Z'),
    config: null,
    runtime: null,
    ...overrides,
  };
}

/**
 * Convergence from the workspace registry `records` live model (ADR 0005). The mirror
 * is never the authority: deliveries overwrite observation columns wholesale (git
 * block, create outcome, runtime overlay included) and never touch annotations; the
 * sweep follows the missing rules and is scoped to the delivering host.
 */
describe('applyWorkspaceRegistrySnapshot', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fixture.close();
  });

  function seedTask(projectId: string, taskId: string, workspaceId: string): void {
    fixture.sqlite
      .prepare(`INSERT INTO projects (id, name) VALUES (?, ?)`)
      .run(projectId, `project-${projectId}`);
    fixture.sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, name, status, workspace_id)
         VALUES (?, ?, ?, 'running', ?)`
      )
      .run(taskId, projectId, `task-${taskId}`, workspaceId);
  }

  function seedSshHost(id: string) {
    fixture.sqlite
      .prepare(`INSERT INTO ssh_connections (id, name, host, username, auth_type)
                VALUES (?, ?, ?, 'dev', 'agent')`)
      .run(id, id, `${id}.example`);
    return { location: 'remote', sshConnectionId: id } as const;
  }

  it('adopts unknown host records with observations populated (wiped-client reconvergence)', async () => {
    const result = await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: {
        'ws-repo': hostRecord({
          id: 'ws-repo',
          kind: 'repository',
          path: '/repos/app',
          parentId: null,
          gitAdminName: null,
        }),
        'wt-1': hostRecord({
          id: 'wt-1',
          lastCreateOutcome: { status: 'succeeded', at: Date.parse('2026-01-01T12:00:00.000Z') },
        }),
      },
      observedAt: Date.parse('2026-01-03T00:00:00.000Z'),
    });

    expect(result).toEqual({
      adopted: 2,
      refreshed: 0,
      markedMissing: 0,
      untracked: 0,
      purgedTombstones: 0,
      purged: 0,
    });

    const registry = createWorkspaceRegistry(fixture.db);
    expect(registry.getLive('wt-1')).toMatchObject({
      origin: 'registered',
      kind: 'worktree',
      path: '/worktrees/wt-1',
      parentId: 'ws-repo',
      config: null,
      observedStatus: 'present',
      observedGit: {
        version: '2',
        branch: 'feature/x',
        dirty: true,
        diffStats: { added: 12, deleted: 3 },
        headOid: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        upstream: {
          remote: 'origin',
          mergeRef: 'refs/heads/feature/x',
          remoteUrl: 'https://example.com/acme/app.git',
        },
        prBreadcrumb: 'https://github.com/acme/app/pull/7',
      },
      lastCreateOutcome: { version: '1', status: 'succeeded' },
      runtimeOverlay: null,
      observedAt: Date.parse('2026-01-03T00:00:00.000Z'),
      location: 'local',
      sshConnectionId: null,
    });

    // Reconvergence is idempotent: a replayed snapshot refreshes instead of duplicating.
    const replay = await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: {
        'ws-repo': hostRecord({ id: 'ws-repo', kind: 'repository', parentId: null }),
        'wt-1': hostRecord({ id: 'wt-1' }),
      },
    });
    expect(replay).toEqual({
      adopted: 0,
      refreshed: 2,
      markedMissing: 0,
      untracked: 0,
      purgedTombstones: 0,
      purged: 0,
    });
  });

  it('replays an unchanged snapshot without writes or invalidations', async () => {
    const input = {
      db: fixture.db,
      host: LOCAL_HOST,
      records: { first: hostRecord({ id: 'first' }), second: hostRecord({ id: 'second' }) },
    };
    await applyWorkspaceRegistrySnapshot(input);
    const before = fixture.sqlite.prepare('SELECT total_changes() AS count').get();
    const poke = vi.spyOn(appDbPokes.workspaces, 'poke');

    expect(await applyWorkspaceRegistrySnapshot(input)).toMatchObject({ refreshed: 0 });

    expect(fixture.sqlite.prepare('SELECT total_changes() AS count').get()).toEqual(before);
    expect(poke).not.toHaveBeenCalled();
  });

  it('updates one observation without rewriting or repeatedly selecting unrelated rows', async () => {
    const records = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => {
        const record = hostRecord({ id: `workspace-${index}` });
        return [record.id, record];
      })
    );
    const input = { db: fixture.db, host: LOCAL_HOST, records };
    await applyWorkspaceRegistrySnapshot(input);
    const registry = createWorkspaceRegistry(fixture.db);
    const unchanged = registry.getLive('workspace-1');
    const before = fixture.sqlite.prepare('SELECT total_changes() AS count').get() as {
      count: number;
    };
    const prepare = vi.spyOn(fixture.sqlite, 'prepare');

    records['workspace-0'] = {
      ...records['workspace-0'],
      lastObservedAt: records['workspace-0'].lastObservedAt + 1,
    };
    expect(await applyWorkspaceRegistrySnapshot(input)).toMatchObject({ refreshed: 1 });

    const selects = prepare.mock.calls.map(([sql]) => sql).filter((sql) => /^select /i.test(sql));
    expect(selects.length).toBeLessThanOrEqual(2);
    expect(selects.some((sql) => /from ["`]?tasks["`]?|from ["`]?projects["`]?/i.test(sql))).toBe(
      false
    );
    const after = fixture.sqlite.prepare('SELECT total_changes() AS count').get() as {
      count: number;
    };
    expect(after.count - before.count).toBe(1);
    expect(registry.getLive('workspace-0')?.observedAt).toBe(records['workspace-0'].lastObservedAt);
    expect(registry.getLive('workspace-1')).toEqual(unchanged);
  });

  it('batches bulk adopt and bulk move without per-row host path scans or annotation queries', async () => {
    const records = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => {
        const record = hostRecord({ id: `workspace-${index}`, path: `/worktrees/a-${index}` });
        return [record.id, record];
      })
    );
    const prepare = vi.spyOn(fixture.sqlite, 'prepare');

    expect(
      await applyWorkspaceRegistrySnapshot({ db: fixture.db, host: LOCAL_HOST, records })
    ).toMatchObject({ adopted: 32, refreshed: 0 });

    const adoptSelects = prepare.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /^select /i.test(sql));
    // Only a constant number of selects, independent of row count (no per-row
    // getLive/findLiveByPath or annotations).
    expect(adoptSelects.length).toBeLessThanOrEqual(4);
    expect(
      adoptSelects.some((sql) => /from ["`]?tasks["`]?|from ["`]?projects["`]?/i.test(sql))
    ).toBe(false);

    prepare.mockClear();
    const movedRecords = Object.fromEntries(
      Object.values(records).map((record, index) => [
        record.id,
        { ...record, path: `/worktrees/b-${index}` },
      ])
    );

    expect(
      await applyWorkspaceRegistrySnapshot({
        db: fixture.db,
        host: LOCAL_HOST,
        records: movedRecords,
      })
    ).toMatchObject({ adopted: 0, refreshed: 32 });

    const moveSelects = prepare.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /^select /i.test(sql));
    expect(moveSelects.length).toBeLessThanOrEqual(2);
    expect(createWorkspaceRegistry(fixture.db).getLive('workspace-0')?.path).toBe('/worktrees/b-0');
    expect(createWorkspaceRegistry(fixture.db).getLive('workspace-31')?.path).toBe(
      '/worktrees/b-31'
    );
  });

  it('does not rewrite a canonical path just because its Windows casing differs', async () => {
    const record = hostRecord({ id: 'workspace', path: 'C:\\Repo' });
    const input = { db: fixture.db, host: LOCAL_HOST, records: { workspace: record } };
    await applyWorkspaceRegistrySnapshot(input);

    record.path = 'c:\\REPO';
    expect(await applyWorkspaceRegistrySnapshot(input)).toMatchObject({ refreshed: 0 });
    expect(createWorkspaceRegistry(fixture.db).getLive('workspace')?.path).toBe('C:\\Repo');
  });

  it('treats a stored v1 observedGit payload as not yet observed and rewrites it as v2', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'wt-1',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/worktrees/wt-1',
    });
    // The exact JSON a pre-v2 desktop stored: version '1', none of the v2 fields.
    // No upcast exists by design — observations are re-derived by the next scan.
    fixture.sqlite.prepare(`UPDATE workspaces SET observed_git = ? WHERE id = 'wt-1'`).run(
      JSON.stringify({
        version: '1',
        branch: 'feature/x',
        dirty: true,
        diffStats: null,
        ahead: null,
        behind: null,
        locked: false,
        prunable: false,
      })
    );

    expect(registry.getLive('wt-1')?.observedGit).toBeNull();

    // The next delivery persists the v2 payload wholesale.
    await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: { 'wt-1': hostRecord({ id: 'wt-1' }) },
    });
    expect(registry.getLive('wt-1')?.observedGit).toMatchObject({
      version: '2',
      branch: 'feature/x',
      headOid: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
      upstream: { remote: 'origin' },
      prBreadcrumb: 'https://github.com/acme/app/pull/7',
    });
  });

  it('overwrites observations wholesale — overlay included — but never touches annotations', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'wt-1',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/worktrees/wt-1',
      config: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    });

    const withOverlay = await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: {
        'wt-1': hostRecord({
          id: 'wt-1',
          runtime: {
            creation: null,
            notices: [],
            activation: {
              phase: 'active',
              scripts: { prepare: 'succeeded', setup: 'running', run: 'pending' },
              activatedAt: Date.parse('2026-01-05T00:00:00.000Z'),
            },
          },
          lastActivatedAt: Date.parse('2026-01-05T00:00:00.000Z'),
        }),
      },
    });
    expect(withOverlay).toEqual({
      adopted: 0,
      refreshed: 1,
      markedMissing: 0,
      untracked: 0,
      purgedTombstones: 0,
      purged: 0,
    });
    expect(registry.getLive('wt-1')).toMatchObject({
      observedGit: { branch: 'feature/x', diffStats: { added: 12, deleted: 3 } },
      lastActivatedAt: Date.parse('2026-01-05T00:00:00.000Z'),
      runtimeOverlay: { version: '1', activation: { phase: 'active' } },
      // The rich-provenance annotation is client-owned; the snapshot cannot touch it.
      config: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    });

    // A daemon restart delivers runtime null — the persisted overlay column clears.
    await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: { 'wt-1': hostRecord({ id: 'wt-1', runtime: null }) },
    });
    expect(registry.getLive('wt-1')).toMatchObject({ runtimeOverlay: null });
  });

  it('carries removal attempts and script outcomes into the mirror observation columns', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'wt-1',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/worktrees/wt-1',
    });

    await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: {
        'wt-1': hostRecord({
          id: 'wt-1',
          lastRemovalAttempt: {
            stage: 'remove',
            class: 'terminal',
            message: 'worktree is locked',
            at: Date.parse('2026-01-06T00:00:00.000Z'),
          },
          runtime: {
            creation: null,
            notices: [],
            activation: null,
            lifecycle: [
              {
                id: 'setup',
                status: 'failed',
                startedAt: Date.parse('2026-01-05T00:00:00.000Z'),
                finishedAt: Date.parse('2026-01-05T00:00:01.000Z'),
                message: 'exit 3',
                params: {},
              },
            ],
          },
        }),
      },
    });
    expect(registry.getLive('wt-1')).toMatchObject({
      lastRemovalAttempt: {
        version: '1',
        stage: 'remove',
        class: 'terminal',
        message: 'worktree is locked',
      },
      runtimeOverlay: {
        version: '1',
        lifecycle: [expect.objectContaining({ id: 'setup', status: 'failed' })],
      },
    });

    // Wholesale refresh: a delivery without the blocks clears the columns.
    await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: { 'wt-1': hostRecord({ id: 'wt-1' }) },
    });
    expect(registry.getLive('wt-1')).toMatchObject({
      lastRemovalAttempt: null,
      runtimeOverlay: null,
    });
  });

  it('sweeps unmatched rows: annotated go visible-missing, pure mirror rows untrack', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'wt-linked',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/worktrees/linked',
      config: null,
    });
    seedTask('project-1', 'task-1', 'wt-linked');
    registry.adopt({
      id: 'wt-mirror',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/worktrees/mirror',
    });

    const result = await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: {},
      observedAt: Date.parse('2026-01-07T00:00:00.000Z'),
    });

    expect(result).toEqual({
      adopted: 0,
      refreshed: 0,
      markedMissing: 1,
      untracked: 1,
      purgedTombstones: 0,
      purged: 1,
    });
    expect(registry.getLive('wt-linked')).toMatchObject({
      observedStatus: 'missing',
      observedAt: Date.parse('2026-01-07T00:00:00.000Z'),
    });
    expect(registry.getLive('wt-mirror')).toBeUndefined();

    const missing = registry.getLive('wt-linked');
    const poke = vi.spyOn(appDbPokes.workspaces, 'poke');
    expect(
      await applyWorkspaceRegistrySnapshot({ db: fixture.db, host: LOCAL_HOST, records: {} })
    ).toMatchObject({ markedMissing: 0 });
    expect(registry.getLive('wt-linked')).toEqual(missing);
    expect(poke).not.toHaveBeenCalled();
  });

  it('stamps an already-missing annotated row that was never observed', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'wt-linked',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/worktrees/linked',
      observedStatus: 'missing',
      config: null,
    });
    seedTask('project-1', 'task-1', 'wt-linked');
    expect(registry.getLive('wt-linked')?.observedAt).toBeNull();

    expect(
      await applyWorkspaceRegistrySnapshot({
        db: fixture.db,
        host: LOCAL_HOST,
        records: {},
        observedAt: Date.parse('2026-01-07T00:00:00.000Z'),
      })
    ).toMatchObject({ markedMissing: 1 });
    expect(registry.getLive('wt-linked')).toMatchObject({
      observedStatus: 'missing',
      observedAt: Date.parse('2026-01-07T00:00:00.000Z'),
    });
  });

  describe('change detection', () => {
    const STAMP = Date.parse('2026-01-02T00:00:00.000Z');

    async function applyOne(record: WorkspaceRecord) {
      return applyWorkspaceRegistrySnapshot({
        db: fixture.db,
        host: LOCAL_HOST,
        records: { [record.id]: record },
      });
    }

    it('refreshes and invalidates a changed field under an unchanged observation time', async () => {
      await applyOne(hostRecord({ id: 'wt', lastObservedAt: STAMP }));
      const poke = vi.spyOn(appDbPokes.workspaces, 'poke');
      const base = hostRecord({ id: 'wt', lastObservedAt: STAMP });

      expect(await applyOne({ ...base, git: { ...base.git!, dirty: false } })).toMatchObject({
        refreshed: 1,
      });
      expect(createWorkspaceRegistry(fixture.db).getLive('wt')?.observedGit?.dirty).toBe(false);
      expect(poke).toHaveBeenCalledTimes(1);
    });

    it('applies an observation stamped earlier than the stored one (Host clock moved back)', async () => {
      await applyOne(hostRecord({ id: 'wt', lastObservedAt: STAMP }));
      const base = hostRecord({ id: 'wt', lastObservedAt: STAMP - 60_000 });

      expect(await applyOne({ ...base, git: { ...base.git!, branch: 'feature/y' } })).toMatchObject(
        { refreshed: 1 }
      );
      expect(createWorkspaceRegistry(fixture.db).getLive('wt')).toMatchObject({
        observedAt: STAMP - 60_000,
        observedGit: { branch: 'feature/y' },
      });
    });

    it('stamps a first observation whose other fields already match', async () => {
      await applyOne(hostRecord({ id: 'wt', lastObservedAt: STAMP }));
      fixture.sqlite.prepare(`UPDATE workspaces SET observed_at = NULL WHERE id = 'wt'`).run();

      expect(await applyOne(hostRecord({ id: 'wt', lastObservedAt: STAMP }))).toMatchObject({
        refreshed: 1,
      });
      expect(createWorkspaceRegistry(fixture.db).getLive('wt')?.observedAt).toBe(STAMP);
    });

    it('clears an undecodable stored observation when the Host delivers none', async () => {
      await applyOne(hostRecord({ id: 'wt', git: null }));
      fixture.sqlite
        .prepare(`UPDATE workspaces SET observed_git = '{"version":"1"' WHERE id = 'wt'`)
        .run();
      expect(createWorkspaceRegistry(fixture.db).getLive('wt')?.observedGit).toBeNull();

      expect(await applyOne(hostRecord({ id: 'wt', git: null }))).toMatchObject({ refreshed: 1 });
      expect(
        fixture.sqlite.prepare(`SELECT observed_git AS raw FROM workspaces WHERE id = 'wt'`).get()
      ).toEqual({ raw: null });
      expect(await applyOne(hostRecord({ id: 'wt', git: null }))).toMatchObject({ refreshed: 0 });
    });

    it('canonicalizes a stored path spelling once, then replays without writes', async () => {
      createWorkspaceRegistry(fixture.db).adopt({
        id: 'wt',
        type: 'local',
        kind: 'worktree',
        location: 'local',
        path: '/worktrees/../worktrees/wt',
      });

      expect(await applyOne(hostRecord({ id: 'wt', path: '/worktrees/wt' }))).toMatchObject({
        refreshed: 1,
      });
      expect(createWorkspaceRegistry(fixture.db).getLive('wt')?.path).toBe('/worktrees/wt');
      expect(await applyOne(hostRecord({ id: 'wt', path: '/worktrees/wt' }))).toMatchObject({
        refreshed: 0,
      });
    });

    it('rejects canonicalizing onto a spelling another live row stores, with no partial write', async () => {
      fixture.db
        .insert(workspaceRegistryTable)
        .values([
          {
            id: 'older',
            type: 'local',
            kind: 'repository',
            location: 'local',
            path: '/repo',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'newer',
            type: 'local',
            kind: 'repository',
            location: 'local',
            path: '/repo/../repo',
            createdAt: '2026-01-02T00:00:00.000Z',
          },
        ])
        .run();
      const before = fixture.db.select().from(workspaceRegistryTable).all();
      const poke = vi.spyOn(appDbPokes.workspaces, 'poke');

      const error = await applyOne(
        hostRecord({ id: 'newer', kind: 'repository', parentId: null, path: '/repo' })
      ).then(
        () => undefined,
        (caught: Error) => caught
      );

      expect(error?.name).not.toBe('SqliteError');
      expect(error?.message).toMatch(/collision|conflict/);
      expect(fixture.db.select().from(workspaceRegistryTable).all()).toEqual(before);
      expect(poke).not.toHaveBeenCalled();
    });
  });

  it('purges a tombstoned row once the delivery confirms the record gone — annotation included', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'wt-doomed',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/worktrees/doomed',
    });
    // Annotated (task-linked) rows normally stay visible as missing; a deletion
    // tombstone overrides that — the user already asked for the row to go.
    seedTask('project-1', 'task-1', 'wt-doomed');
    registry.tombstone('wt-doomed', {
      version: '1',
      targetRecordId: 'wt-doomed',
      tombstonedAt: Date.parse('2026-01-06T00:00:00.000Z'),
      options: { deleteBranch: true, deleteConversations: false },
    });

    // While the record is still delivered, the tombstoned row refreshes and waits.
    const pending = await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: { 'wt-doomed': hostRecord({ id: 'wt-doomed', path: '/worktrees/doomed' }) },
    });
    expect(pending).toEqual({
      adopted: 0,
      refreshed: 1,
      markedMissing: 0,
      untracked: 0,
      purgedTombstones: 0,
      purged: 0,
    });
    expect(registry.getLive('wt-doomed')?.deletionTombstone).toMatchObject({
      targetRecordId: 'wt-doomed',
    });

    // The record disappears from the delivery: mirror-confirmed gone, purge.
    const purged = await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: {},
    });
    expect(purged).toEqual({
      adopted: 0,
      refreshed: 0,
      markedMissing: 0,
      untracked: 0,
      purgedTombstones: 1,
      purged: 0,
    });
    expect(registry.getLive('wt-doomed')).toBeUndefined();
  });

  it('scopes the sweep to the snapshot host; other hosts are untouched', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    const otherRemote = seedSshHost('ssh-2');
    registry.adopt({
      id: 'wt-remote',
      type: 'project-ssh',
      kind: 'worktree',
      ...seedSshHost('ssh-1'),
      path: '/remote/worktree',
      observedStatus: 'present',
    });

    const result = await applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: { local: hostRecord({ id: 'local', path: '/remote/worktree' }) },
    });

    expect(result).toEqual({
      adopted: 1,
      refreshed: 0,
      markedMissing: 0,
      untracked: 0,
      purgedTombstones: 0,
      purged: 0,
    });
    expect(registry.getLive('wt-remote')).toMatchObject({ observedStatus: 'present' });

    expect(
      await applyWorkspaceRegistrySnapshot({
        db: fixture.db,
        host: otherRemote,
        records: { remote: hostRecord({ id: 'remote', path: '/remote/worktree' }) },
      })
    ).toMatchObject({ adopted: 1, untracked: 0 });
    expect(registry.getLive('local')).toMatchObject({ path: '/remote/worktree' });
    expect(registry.getLive('wt-remote')).toMatchObject({ path: '/remote/worktree' });
  });

  it('skips a delivered untracked id and lets a new record take its path after it is gone', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    const old = hostRecord({ id: 'old', path: '/worktrees/reused' });
    const input = { db: fixture.db, host: LOCAL_HOST };
    await applyWorkspaceRegistrySnapshot({ ...input, records: { old } });
    registry.untrack(['old'], '2026-01-06T00:00:00.000Z');

    expect(await applyWorkspaceRegistrySnapshot({ ...input, records: { old } })).toMatchObject({
      adopted: 0,
      refreshed: 0,
    });
    const replacement = hostRecord({ id: 'replacement', path: old.path });
    expect(
      await applyWorkspaceRegistrySnapshot({ ...input, records: { replacement } })
    ).toMatchObject({ adopted: 1 });
    expect(registry.getLive('old')).toBeUndefined();
    expect(registry.getLive('replacement')?.path).toBe(old.path);
  });

  it('rejects an id/path collision before adopting, refreshing, or sweeping anything', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'desktop-id',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/repo',
      observedStatus: 'present',
    });
    registry.adopt({
      id: 'would-be-swept',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/work/old',
      observedStatus: 'present',
    });

    const application = applyWorkspaceRegistrySnapshot({
      db: fixture.db,
      host: LOCAL_HOST,
      records: {
        'host-id': hostRecord({
          id: 'host-id',
          kind: 'repository',
          path: '/repo',
          parentId: null,
        }),
      },
    });

    await expect(application).rejects.toMatchObject({
      name: 'WorkspaceIdentityConflictError',
      path: '/repo',
      incomingId: 'host-id',
      conflictingId: 'desktop-id',
    });
    expect(registry.getLive('host-id')).toBeUndefined();
    expect(registry.getLive('desktop-id')).toMatchObject({
      path: '/repo',
      observedStatus: 'present',
    });
    expect(registry.getLive('would-be-swept')).toMatchObject({
      path: '/work/old',
      observedStatus: 'present',
    });
  });

  it('rejects a Windows casing collision before changing the mirror', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'desktop-id',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: 'C:\\Repo',
      observedStatus: 'present',
    });

    await expect(
      applyWorkspaceRegistrySnapshot({
        db: fixture.db,
        host: LOCAL_HOST,
        records: {
          'host-id': hostRecord({
            id: 'host-id',
            kind: 'repository',
            path: 'c:\\REPO',
            parentId: null,
          }),
        },
      })
    ).rejects.toMatchObject({
      name: 'WorkspaceIdentityConflictError',
      incomingId: 'host-id',
      conflictingId: 'desktop-id',
    });
    expect(registry.getLive('desktop-id')?.path).toBe('C:\\Repo');
    expect(registry.getLive('host-id')).toBeUndefined();
  });

  it('rejects duplicate Host path ownership even when neither id exists locally', async () => {
    await expect(
      applyWorkspaceRegistrySnapshot({
        db: fixture.db,
        host: LOCAL_HOST,
        records: {
          first: hostRecord({ id: 'first', path: '/same' }),
          second: hostRecord({ id: 'second', path: '/same' }),
        },
      })
    ).rejects.toBeInstanceOf(WorkspaceIdentityConflictError);
    expect(createWorkspaceRegistry(fixture.db).getLive('first')).toBeUndefined();
    expect(createWorkspaceRegistry(fixture.db).getLive('second')).toBeUndefined();
  });

  it('applies a valid path swap without depending on snapshot record order', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.adopt({
      id: 'first',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/first',
    });
    registry.adopt({
      id: 'second',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/second',
    });

    await expect(
      applyWorkspaceRegistrySnapshot({
        db: fixture.db,
        host: LOCAL_HOST,
        records: {
          first: hostRecord({ id: 'first', path: '/second' }),
          second: hostRecord({ id: 'second', path: '/first' }),
        },
      })
    ).resolves.toMatchObject({ refreshed: 2 });
    expect(registry.getLive('first')).toMatchObject({ path: '/second' });
    expect(registry.getLive('second')).toMatchObject({ path: '/first' });
  });

  it('releases a moved path before an earlier record takes it', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    const existing = hostRecord({ id: 'existing', path: '/before' });
    const input = { db: fixture.db, host: LOCAL_HOST };
    await applyWorkspaceRegistrySnapshot({ ...input, records: { existing } });

    expect(
      await applyWorkspaceRegistrySnapshot({
        ...input,
        records: {
          incoming: hostRecord({ id: 'incoming', path: '/before' }),
          existing: { ...existing, path: '/after' },
        },
      })
    ).toMatchObject({ adopted: 1, refreshed: 1 });
    expect(registry.getLive('existing')?.path).toBe('/after');
    expect(registry.getLive('incoming')?.path).toBe('/before');
  });

  /**
   * Untracked rows only stop sync from adopting again a record the host still lists. Once
   * the host's own full snapshot no longer lists the record, sync deletes the row, unless
   * something on the desktop still names it.
   */
  describe('purge of records the host confirms gone', () => {
    function storedIds(): string[] {
      return (
        fixture.sqlite.prepare('SELECT id FROM workspaces ORDER BY id').all() as { id: string }[]
      ).map(({ id }) => id);
    }

    function seedUntracked(
      id: string,
      options: {
        parentId?: string | null;
        host?: WorkspaceHostIdentity;
      } = {}
    ): void {
      const registry = createWorkspaceRegistry(fixture.db);
      const host = options.host ?? LOCAL_HOST;
      registry.adopt({
        id,
        type: host.location === 'remote' ? 'project-ssh' : 'local',
        kind: 'worktree',
        ...host,
        path: `/worktrees/${id}`,
        parentId: options.parentId ?? null,
      });
      registry.untrack([id], '2026-01-06T00:00:00.000Z');
    }

    function seedAutomation(id: string, workspaceId: string, deletedAt: number | null): void {
      const taskConfig = JSON.stringify({
        version: '1',
        taskConfig: { version: '1', name: 'Nightly' },
        workspaceConfig: {
          version: '2',
          git: { kind: 'none' },
          workspace: { kind: 'repository-instance', workspaceId },
        },
      });
      fixture.sqlite
        .prepare(
          `INSERT INTO automations
             (id, name, task_config, enabled, revision, created_at, updated_at, deleted_at)
           VALUES (?, ?, ?, 1, 1, 0, 0, ?)`
        )
        .run(id, `automation-${id}`, taskConfig, deletedAt);
    }

    async function deliver(
      records: Record<string, WorkspaceRecord> = {},
      host: WorkspaceHostIdentity = LOCAL_HOST
    ) {
      return applyWorkspaceRegistrySnapshot({ db: fixture.db, host, records });
    }

    it('deletes an untracked row the snapshot no longer lists, and keeps one it still lists', async () => {
      seedUntracked('wt-gone');
      seedUntracked('wt-still-listed');

      const result = await deliver({ 'wt-still-listed': hostRecord({ id: 'wt-still-listed' }) });

      expect(result).toMatchObject({ adopted: 0, purged: 1 });
      expect(storedIds()).toEqual(['wt-still-listed']);
      // The kept row still stops the listed record from coming back.
      expect(createWorkspaceRegistry(fixture.db).getLive('wt-still-listed')).toBeUndefined();
    });

    it('deletes a pure mirror row in the same pass that untracks it', async () => {
      await deliver({ 'wt-mirror': hostRecord({ id: 'wt-mirror' }) });
      expect(storedIds()).toEqual(['wt-mirror']);

      expect(await deliver()).toMatchObject({ untracked: 1, purged: 1 });
      expect(storedIds()).toEqual([]);
    });

    it('keeps rows that a task names, archived and deleted tasks included', async () => {
      seedUntracked('wt-active-task');
      seedUntracked('wt-archived-task');
      seedUntracked('wt-deleted-task');
      seedUntracked('wt-free');
      seedTask('project-1', 'task-active', 'wt-active-task');
      fixture.sqlite
        .prepare(
          `INSERT INTO tasks (id, project_id, name, status, workspace_id, archived_at, deleted_at)
           VALUES ('task-archived', 'project-1', 'archived', 'done', 'wt-archived-task', '2026-01-05', NULL),
                  ('task-deleted', 'project-1', 'deleted', 'done', 'wt-deleted-task', NULL, '2026-01-05')`
        )
        .run();

      expect(await deliver()).toMatchObject({ purged: 1 });
      expect(storedIds()).toEqual(['wt-active-task', 'wt-archived-task', 'wt-deleted-task']);
    });

    it('keeps rows that a project names, soft-deleted projects included', async () => {
      seedUntracked('repo-live');
      seedUntracked('repo-deleted');
      seedUntracked('wt-free');
      fixture.sqlite
        .prepare(
          `INSERT INTO projects (id, name, repository_workspace_id, deleted_at)
           VALUES ('project-live', 'live', 'repo-live', NULL),
                  ('project-deleted', 'deleted', 'repo-deleted', '2026-01-05')`
        )
        .run();

      expect(await deliver()).toMatchObject({ purged: 1 });
      expect(storedIds()).toEqual(['repo-deleted', 'repo-live']);
    });

    it('keeps rows that an automation runs in, deleted automations included', async () => {
      seedUntracked('wt-automation');
      seedUntracked('wt-deleted-automation');
      seedUntracked('wt-free');
      seedAutomation('automation-live', 'wt-automation', null);
      seedAutomation('automation-deleted', 'wt-deleted-automation', 1);

      expect(await deliver()).toMatchObject({ purged: 1 });
      expect(storedIds()).toEqual(['wt-automation', 'wt-deleted-automation']);
    });

    it('never deletes a row with a deletion tombstone', async () => {
      const registry = createWorkspaceRegistry(fixture.db);
      for (const id of ['wt-pending', 'wt-released']) {
        registry.adopt({
          id,
          type: 'local',
          kind: 'worktree',
          location: 'local',
          path: `/worktrees/${id}`,
        });
        registry.tombstone(id, {
          version: '1',
          targetRecordId: id,
          tombstonedAt: Date.parse('2026-01-06T00:00:00.000Z'),
          options: { deleteBranch: true, deleteConversations: false },
        });
      }
      // Untrack-anyway releases the row but keeps its tombstone (ADR 0006).
      registry.untrack(['wt-released'], '2026-01-06T00:00:00.000Z');

      // The pending one is confirmed gone here and untracked, tombstone kept.
      expect(await deliver()).toMatchObject({ purgedTombstones: 1, purged: 0 });
      expect(storedIds()).toEqual(['wt-pending', 'wt-released']);
      expect(await deliver()).toMatchObject({ purged: 0 });
      expect(storedIds()).toEqual(['wt-pending', 'wt-released']);
    });

    it('keeps a parent while a row that stays still names it, up the whole chain', async () => {
      seedUntracked('repo-kept');
      seedUntracked('wt-middle', { parentId: 'repo-kept' });
      seedUntracked('wt-child', { parentId: 'wt-middle' });
      seedTask('project-1', 'task-1', 'wt-child');
      seedUntracked('repo-gone');
      seedUntracked('wt-gone', { parentId: 'repo-gone' });

      expect(await deliver()).toMatchObject({ purged: 2 });
      expect(storedIds()).toEqual(['repo-kept', 'wt-child', 'wt-middle']);
    });

    it('keeps a parent that a live row still names', async () => {
      seedUntracked('repo-parent');
      const live = hostRecord({ id: 'wt-live', parentId: 'repo-parent' });

      expect(await deliver({ 'wt-live': live })).toMatchObject({ adopted: 1, purged: 0 });
      expect(storedIds()).toEqual(['repo-parent', 'wt-live']);
    });

    it('only deletes rows of the host that sent the snapshot', async () => {
      const remote = seedSshHost('ssh-1');
      seedUntracked('wt-local');
      seedUntracked('wt-remote', { host: remote });

      expect(await deliver({}, remote)).toMatchObject({ purged: 1 });
      expect(storedIds()).toEqual(['wt-local']);
    });

    it('deletes a large backlog in batches of 500 ids', async () => {
      const ids = Array.from(
        { length: 1201 },
        (_, index) => `wt-${String(index).padStart(4, '0')}`
      );
      fixture.sqlite.transaction(() => {
        for (const id of ids) seedUntracked(id);
      })();
      const prepare = vi.spyOn(fixture.sqlite, 'prepare');

      expect(await deliver()).toMatchObject({ purged: 1201 });

      const deletes = prepare.mock.calls
        .map(([sql]) => sql)
        .filter((sql) => /^delete from ["`]?workspaces["`]?/i.test(sql));
      expect(deletes).toHaveLength(3);
      expect(storedIds()).toEqual([]);
    });
  });
});
