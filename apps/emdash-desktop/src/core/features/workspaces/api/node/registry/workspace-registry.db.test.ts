import type { WorkspaceRecord } from '@emdash/core/runtimes/workspace-registry/api';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sshConnections } from '@core/services/app-db/node/schema';
import {
  createWorkspaceRegistry,
  isAnnotatedWorkspace,
  workspaceRegistryTable,
} from './workspace-registry';

const LOCAL_HOST = { location: 'local', sshConnectionId: null } as const;

function hostRecord(id: string, path: string, kind: WorkspaceRecord['kind'] = 'repository') {
  return {
    id,
    kind,
    path,
    parentId: null,
    origin: 'registered' as const,
    gitAdminName: null,
    observedStatus: 'present' as const,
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
  } satisfies WorkspaceRecord;
}

describe('WorkspaceRegistry', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fixture.close();
  });

  it('registers managed rows and adopts rows without provenance', async () => {
    const registry = createWorkspaceRegistry(fixture.db, {
      now: () => '2026-01-01T00:00:00.000Z',
    });

    registry.recordCreationIntent({
      id: 'managed',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/repo/managed',
      config: { version: '2', git: { kind: 'none' }, workspace: { kind: 'new-worktree' } },
    });
    registry.adopt({
      id: 'adopted',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/repo/adopted',
    });

    expect(registry.getLive('managed')?.config).not.toBeNull();
    expect(registry.getLive('adopted')?.config).toBeNull();
  });

  it('refreshes only host observations', async () => {
    const registry = createWorkspaceRegistry(fixture.db, {
      now: () => '2026-01-02T00:00:00.000Z',
    });
    registry.adopt({
      id: 'workspace',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/old',
    });

    registry.refresh('workspace', {
      path: '/new',
      observedStatus: 'present',
      observedGit: {
        version: '2',
        branch: 'main',
        dirty: true,
        diffStats: null,
        ahead: null,
        behind: null,
        locked: false,
        prunable: false,
        headOid: null,
        upstream: null,
        prBreadcrumb: null,
      },
      observedAt: Date.parse('2026-01-01T00:00:00.000Z'),
    });

    expect(registry.getLive('workspace')).toMatchObject({
      path: '/new',
      observedStatus: 'present',
      observedGit: { version: '2', branch: 'main', dirty: true },
      observedAt: Date.parse('2026-01-01T00:00:00.000Z'),
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
  });

  it.each([
    ['/repo', '/repo'],
    ['C:\\Repo', 'c:\\REPO'],
  ])('refreshes an unchanged stored path without scanning the host: %s', (path, incoming) => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.adopt({ id: 'workspace', type: 'local', location: 'local', path });
    const lookup = vi.spyOn(registry, 'findLiveByPath');

    registry.refresh('workspace', { path: incoming, observedStatus: 'present' });

    expect(lookup).not.toHaveBeenCalled();
    expect(registry.getLive('workspace')).toMatchObject({ path, observedStatus: 'present' });
  });

  it('scans the host once when a refresh canonicalizes the stored spelling', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.adopt({ id: 'workspace', type: 'local', location: 'local', path: '/repo/../repo' });
    const lookup = vi.spyOn(registry, 'findLiveByPath');

    registry.refresh('workspace', { path: '/repo', observedStatus: 'present' });
    registry.refresh('workspace', { path: '/repo', observedStatus: 'present' });

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(registry.getLive('workspace')?.path).toBe('/repo');
  });

  it('still rejects a refresh that moves into another workspace path', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.adopt({ id: 'first', type: 'local', location: 'local', path: '/first' });
    registry.adopt({ id: 'second', type: 'local', location: 'local', path: '/second' });

    expect(() => registry.refresh('first', { path: '/second' })).toThrow('collision');
    expect(registry.getLive('first')?.path).toBe('/first');
  });

  function insertLegacyRows(
    rows: ReadonlyArray<{
      id: string;
      path: string;
      createdAt: string;
      location?: 'local' | 'remote';
      sshConnectionId?: string | null;
    }>
  ): void {
    fixture.db
      .insert(workspaceRegistryTable)
      .values(
        rows.map((row) => ({
          id: row.id,
          type: row.location === 'remote' ? ('project-ssh' as const) : ('local' as const),
          kind: 'repository' as const,
          location: row.location ?? 'local',
          sshConnectionId: row.sshConnectionId ?? null,
          path: row.path,
          createdAt: row.createdAt,
        }))
      )
      .run();
  }

  function thrownBy(run: () => unknown): Error | undefined {
    try {
      run();
      return undefined;
    } catch (error) {
      return error as Error;
    }
  }

  it.each([['newer'], ['older']])(
    'rejects canonicalizing the %s spelling onto a path another live row stores',
    (refreshedId) => {
      // Two live rows can coexist on one Host: the unique index compares exact strings.
      insertLegacyRows([
        {
          id: 'older',
          path: refreshedId === 'older' ? '/repo/../repo' : '/repo',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'newer',
          path: refreshedId === 'newer' ? '/repo/../repo' : '/repo',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ]);
      const registry = createWorkspaceRegistry(fixture.db);
      const before = fixture.db.select().from(workspaceRegistryTable).all();

      const error = thrownBy(() =>
        registry.refresh(refreshedId, { path: '/repo', observedStatus: 'present' })
      );

      expect(error?.name).not.toBe('SqliteError');
      expect(error?.message).toMatch(/collision/);
      expect(fixture.db.select().from(workspaceRegistryTable).all()).toEqual(before);
    }
  );

  it('checks the target Host, not the source Host, when a refresh changes host', () => {
    fixture.db
      .insert(sshConnections)
      .values({ id: 'ssh-1', name: 'One', host: 'one.example', username: 'user' })
      .run();
    insertLegacyRows([
      { id: 'local-ws', path: 'C:\\Repo', createdAt: '2026-01-01T00:00:00.000Z' },
      {
        id: 'remote-ws',
        path: 'c:\\REPO',
        createdAt: '2026-01-02T00:00:00.000Z',
        location: 'remote',
        sshConnectionId: 'ssh-1',
      },
    ]);
    const registry = createWorkspaceRegistry(fixture.db);

    expect(() =>
      registry.refresh('remote-ws', { location: 'local', sshConnectionId: null, path: 'c:\\REPO' })
    ).toThrow('collision');
    expect(() =>
      registry.refresh('remote-ws', { location: 'local', sshConnectionId: null })
    ).toThrow('collision');
    expect(() => registry.refresh('remote-ws', { location: 'local' })).toThrow('collision');
    expect(registry.getLive('remote-ws')).toMatchObject({
      location: 'remote',
      sshConnectionId: 'ssh-1',
      path: 'c:\\REPO',
    });
    expect(registry.pathCollisions()).toEqual([]);
  });

  it('refreshes one row of a pre-existing collision in place without writing a new path', () => {
    // Deliberate, matching the Host record store: an in-place refresh that keeps the
    // stored path string cannot create or widen a collision, so it is not rejected;
    // the group stays reported by pathCollisions() for explicit repair.
    insertLegacyRows([
      { id: 'older', path: 'C:\\Repo', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'newer', path: 'C:\\REPO', createdAt: '2026-01-02T00:00:00.000Z' },
    ]);
    const registry = createWorkspaceRegistry(fixture.db);

    expect(registry.refresh('newer', { path: 'c:\\repo', observedStatus: 'missing' })).toBe(1);

    expect(registry.getLive('newer')).toMatchObject({
      path: 'C:\\REPO',
      observedStatus: 'missing',
    });
    expect(registry.getLive('older')?.path).toBe('C:\\Repo');
    expect(registry.pathCollisions().map((group) => group.map((row) => row.id))).toEqual([
      ['older', 'newer'],
    ]);
  });

  it('claims a Host record and explicitly retracks the same canonical id', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    const config = {
      version: '2' as const,
      git: { kind: 'none' as const },
      workspace: { kind: 'new-worktree' as const },
    };
    const first = registry.claim({
      host: LOCAL_HOST,
      record: hostRecord('canonical', '/repo'),
      config,
    });
    expect(first).toMatchObject({ success: true, data: { id: 'canonical', config } });

    registry.untrack(['canonical'], '2026-01-01T00:00:00.000Z');
    expect(registry.getLive('canonical')).toBeUndefined();
    const retracked = registry.claim({
      host: LOCAL_HOST,
      record: hostRecord('canonical', '/repo'),
    });
    expect(retracked).toMatchObject({
      success: true,
      data: { id: 'canonical', untrackedAt: null, config },
    });
  });

  it('refuses Claim resurrection through a pending Tombstone', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'doomed',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/repo',
    });
    registry.tombstone('doomed', {
      version: '1',
      targetRecordId: 'doomed',
      tombstonedAt: 1,
      options: { deleteBranch: false, deleteConversations: false },
    });

    expect(registry.claim({ host: LOCAL_HOST, record: hostRecord('doomed', '/repo') })).toEqual({
      success: false,
      error: { type: 'workspace-tombstoned', workspaceId: 'doomed' },
    });
  });

  it('refuses a competing live id at the canonical Host path', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'legacy',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/repo',
    });

    expect(registry.claim({ host: LOCAL_HOST, record: hostRecord('canonical', '/repo') })).toEqual({
      success: false,
      error: {
        type: 'workspace-identity-conflict',
        path: '/repo',
        incomingId: 'canonical',
        conflictingId: 'legacy',
      },
    });
  });

  it('treats Windows casing variants as one persistent workspace identity', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'display-owner',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: 'C:\\Repo',
    });

    expect(
      registry.claim({ host: LOCAL_HOST, record: hostRecord('incoming', 'c:\\REPO') })
    ).toEqual({
      success: false,
      error: {
        type: 'workspace-identity-conflict',
        path: 'c:\\REPO',
        incomingId: 'incoming',
        conflictingId: 'display-owner',
      },
    });
    expect(registry.findLiveByPath('local', null, 'c:\\repo')?.path).toBe('C:\\Repo');

    const refreshed = registry.claim({
      host: LOCAL_HOST,
      record: hostRecord('display-owner', 'c:\\REPO'),
    });
    expect(refreshed).toMatchObject({ success: true, data: { path: 'C:\\Repo' } });
  });

  it('reports pre-existing Windows identity collisions deterministically without deleting them', () => {
    fixture.db
      .insert(workspaceRegistryTable)
      .values([
        {
          id: 'newer',
          type: 'local',
          kind: 'repository',
          location: 'local',
          path: 'c:\\REPO',
          createdAt: '2026-01-02T00:00:00.000Z',
        },
        {
          id: 'older',
          type: 'local',
          kind: 'repository',
          location: 'local',
          path: 'C:\\Repo',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ])
      .run();

    const registry = createWorkspaceRegistry(fixture.db);
    expect(registry.pathCollisions().map((group) => group.map((row) => row.id))).toEqual([
      ['older', 'newer'],
    ]);
    expect(registry.findLiveByPath('local', null, 'C:\\repo')?.id).toBe('older');
    expect(fixture.db.select().from(workspaceRegistryTable).all()).toHaveLength(2);
  });

  it('keeps POSIX persistent workspace identity case-sensitive', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'upper',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/Repo',
    });
    registry.recordCreationIntent({
      id: 'lower',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/repo',
    });

    expect(registry.findLiveByPath('local', null, '/Repo')?.id).toBe('upper');
    expect(registry.findLiveByPath('local', null, '/repo')?.id).toBe('lower');
  });

  it('accepts Host canonicalization of a path spelling for the same id', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.recordCreationIntent({
      id: 'legacy',
      type: 'local',
      kind: 'repository',
      location: 'local',
      path: '/repo/../repo',
    });

    const claimed = registry.claim({ host: LOCAL_HOST, record: hostRecord('legacy', '/repo') });
    expect(claimed).toMatchObject({ success: true, data: { path: '/repo' } });
  });

  it('explicitly retracks a Host-confirmed id without teaching Claim to change Hosts', () => {
    const registry = createWorkspaceRegistry(fixture.db);
    fixture.db
      .insert(sshConnections)
      .values([
        { id: 'ssh-old', name: 'Old', host: 'old.example', username: 'user' },
        { id: 'ssh-new', name: 'New', host: 'new.example', username: 'user' },
      ])
      .run();
    registry.recordCreationIntent({
      id: 'workspace',
      type: 'project-ssh',
      kind: 'repository',
      location: 'remote',
      sshConnectionId: 'ssh-old',
      path: '/repo/../repo',
    });
    const record = hostRecord('workspace', '/repo');
    const destination = { location: 'remote' as const, sshConnectionId: 'ssh-new' };

    expect(registry.claim({ host: destination, record })).toMatchObject({
      success: false,
      error: { type: 'workspace-identity-conflict' },
    });
    expect(
      registry.retrack(
        { host: destination, record },
        { location: 'remote', sshConnectionId: 'ssh-old' }
      )
    ).toMatchObject({
      success: true,
      data: { id: 'workspace', path: '/repo', sshConnectionId: 'ssh-new' },
    });
  });

  it('untracks atomically through an optional transaction', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.adopt({
      id: 'workspace',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/repo/worktree',
    });

    const changed = fixture.db.transaction((tx) =>
      registry.untrack(
        ['workspace'],
        '2026-01-01T00:00:00.000Z',
        { observedStatus: 'missing', observedAt: Date.parse('2026-01-01T00:00:00.000Z') },
        tx
      )
    );
    expect(changed).toBe(1);
    expect(registry.getLive('workspace')).toBeUndefined();
  });

  it('purges only rows that are already untracked', async () => {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.adopt({
      id: 'workspace',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/repo/worktree',
    });

    expect(() => registry.purge(['workspace'])).toThrow('must be untracked');
    registry.untrack(['workspace'], '2026-01-01T00:00:00.000Z');
    expect(registry.purge(['workspace'])).toBe(1);
    expect(
      fixture.db
        .select()
        .from(workspaceRegistryTable)
        .all()
        .map((row) => row.id)
    ).not.toContain('workspace');
  });

  it('defines annotations as provenance or desktop links', () => {
    expect(isAnnotatedWorkspace({ config: { version: '2' }, hasTaskLink: false })).toBe(true);
    expect(isAnnotatedWorkspace({ config: null, hasTaskLink: true })).toBe(true);
    expect(isAnnotatedWorkspace({ config: null, isProjectRepository: true })).toBe(true);
    expect(isAnnotatedWorkspace({ config: null })).toBe(false);
  });
});
