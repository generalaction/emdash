import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceRegistry,
  workspaceRegistryTable,
} from '@core/features/workspaces/api/node/registry';
import { tasks } from '@core/services/app-db/node/schema';
import {
  HostRecordSnapshots,
  previewWorkspaceCleanup,
  readDatabaseSpace,
  runWorkspaceCleanup,
} from './workspace-cleanup';

const NOW = new Date('2026-02-01T00:00:00.000Z');

describe('workspace cleanup', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let hostRecords: HostRecordSnapshots;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    hostRecords = new HostRecordSnapshots();
  });

  afterEach(() => {
    fixture.close();
  });

  function addWorkspace(
    id: string,
    options: { kind?: 'worktree' | 'repository'; missing?: boolean; untracked?: boolean } = {}
  ) {
    const registry = createWorkspaceRegistry(fixture.db);
    registry.adopt({
      id,
      type: 'local',
      kind: options.kind ?? 'worktree',
      location: 'local',
      path: `/repo/${id}`,
      observedStatus: options.missing ? 'missing' : 'present',
    });
    if (options.untracked) registry.untrack([id], '2026-01-01T00:00:00.000Z');
  }

  async function addProjectWithTask(repositoryId: string, taskWorkspaceId: string) {
    fixture.sqlite
      .prepare(`INSERT INTO projects (id, name, repository_workspace_id) VALUES (?, ?, ?)`)
      .run('project-1', 'Project', repositoryId);
    await fixture.db.insert(tasks).values({
      id: 'task-1',
      projectId: 'project-1',
      name: 'Task',
      status: 'archived',
      archivedAt: '2026-01-15T00:00:00.000Z',
      workspaceId: taskWorkspaceId,
    });
  }

  function storedIds(): string[] {
    return fixture.db
      .select({ id: workspaceRegistryTable.id })
      .from(workspaceRegistryTable)
      .all()
      .map(({ id }) => id)
      .sort();
  }

  it('deletes unreferenced untracked rows and keeps referenced ones', async () => {
    addWorkspace('dead', { untracked: true });
    addWorkspace('repo', { kind: 'repository', untracked: true });
    addWorkspace('task-worktree', { untracked: true });
    addWorkspace('live');
    await addProjectWithTask('repo', 'task-worktree');
    hostRecords.record(LOCAL_HOST_REF, ['live']);

    expect(previewWorkspaceCleanup(fixture.db, hostRecords)).toMatchObject({
      deletedRecords: 1,
      missingWorktrees: 0,
      waitingForHost: 0,
    });
    const report = runWorkspaceCleanup(fixture.db, hostRecords, {
      compactDatabase: false,
      now: () => NOW,
    });

    expect(report).toEqual({
      deletedRecords: 1,
      missingWorktrees: 0,
      waitingForHost: 0,
      compaction: { status: 'skipped' },
    });
    expect(storedIds()).toEqual(['live', 'repo', 'task-worktree']);
  });

  it('does nothing to untracked rows until the host delivers a snapshot without them', () => {
    addWorkspace('dead', { untracked: true });

    const before = runWorkspaceCleanup(fixture.db, hostRecords, { compactDatabase: false });
    expect(before.deletedRecords).toBe(0);
    expect(before.waitingForHost).toBe(1);
    expect(storedIds()).toEqual(['dead']);

    hostRecords.record(LOCAL_HOST_REF, ['dead']);
    runWorkspaceCleanup(fixture.db, hostRecords, { compactDatabase: false });
    expect(storedIds()).toEqual(['dead']);

    hostRecords.record(LOCAL_HOST_REF, []);
    runWorkspaceCleanup(fixture.db, hostRecords, { compactDatabase: false });
    expect(storedIds()).toEqual([]);
  });

  it('untracks unreferenced missing worktrees and leaves task-linked ones visible', async () => {
    addWorkspace('repo', { kind: 'repository' });
    addWorkspace('missing-orphan', { missing: true });
    addWorkspace('missing-listed', { missing: true });
    addWorkspace('missing-task', { missing: true });
    await addProjectWithTask('repo', 'missing-task');
    hostRecords.record(LOCAL_HOST_REF, ['repo', 'missing-listed']);

    const report = runWorkspaceCleanup(fixture.db, hostRecords, {
      compactDatabase: false,
      now: () => NOW,
    });

    expect(report.missingWorktrees).toBe(2);
    const registry = createWorkspaceRegistry(fixture.db);
    expect(registry.getLive('missing-task')?.observedStatus).toBe('missing');
    expect(registry.getLive('missing-listed')).toBeUndefined();
    // Still listed by the host: the untracked row stays as the re-adoption guard.
    expect(storedIds()).toEqual(['missing-listed', 'missing-task', 'repo']);
  });

  it('cleans up a backlog larger than SQLite allows in one statement', () => {
    // Above SQLite's default bound-parameter limit (32766), so one statement per verb would fail.
    const count = 33_000;
    addWorkspace('dead', { untracked: true });
    addWorkspace('missing', { missing: true });
    // Copy each template row `count` times in SQL; adopting this many rows one by one is slow.
    const columns = (
      fixture.sqlite.prepare(`PRAGMA table_info(workspaces)`).all() as { name: string }[]
    ).map(({ name }) => name);
    const copied = columns.map((name) =>
      name === 'id' ? `id || '-' || n` : name === 'path' ? `path || '-' || n` : name
    );
    for (const template of ['dead', 'missing']) {
      fixture.sqlite
        .prepare(
          `WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n + 1 < ?)
           INSERT INTO workspaces (${columns.join(', ')})
           SELECT ${copied.join(', ')} FROM workspaces, seq WHERE id = ?`
        )
        .run(count, template);
    }
    fixture.sqlite.prepare(`DELETE FROM workspaces WHERE id IN ('dead', 'missing')`).run();
    const missingIds = Array.from({ length: count }, (_, index) => `missing-${index}`);
    hostRecords.record(LOCAL_HOST_REF, missingIds);

    const report = runWorkspaceCleanup(fixture.db, hostRecords, { compactDatabase: false });

    expect(report).toMatchObject({ deletedRecords: count, missingWorktrees: count });
    // Missing rows the host still lists stay as untracked re-adoption guards.
    expect(storedIds()).toHaveLength(count);
    expect(createWorkspaceRegistry(fixture.db).getLive('missing-0')).toBeUndefined();
  });

  it('runs VACUUM only when asked and reports the bytes it freed', () => {
    fixture.sqlite.exec(`
      CREATE TABLE cleanup_bloat (payload TEXT);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      INSERT INTO cleanup_bloat SELECT hex(randomblob(512)) FROM n;
      DROP TABLE cleanup_bloat;
    `);
    const bloated = readDatabaseSpace(fixture.db);
    expect(bloated.freeBytes).toBeGreaterThan(0);

    const skipped = runWorkspaceCleanup(fixture.db, hostRecords, { compactDatabase: false });
    expect(skipped.compaction).toEqual({ status: 'skipped' });
    expect(readDatabaseSpace(fixture.db).freeBytes).toBe(bloated.freeBytes);

    const report = runWorkspaceCleanup(fixture.db, hostRecords, { compactDatabase: true });
    expect(report.compaction).toMatchObject({ status: 'done', bytesBefore: bloated.totalBytes });
    if (report.compaction.status !== 'done') throw new Error('expected compaction');
    expect(report.compaction.bytesFreed).toBeGreaterThan(0);
    expect(report.compaction.bytesAfter).toBe(bloated.totalBytes - report.compaction.bytesFreed);
    expect(readDatabaseSpace(fixture.db).freeBytes).toBe(0);
  });
});
