/**
 * Counterexample FK-R7 (invariants/5, issue #3595): Ctrl+K listed tasks of a project whose
 * deletion was interrupted (row tombstoned) or whose rows were purged without the
 * `project:deleted` event reaching the index. The index rows are only removed by that
 * event, so the query itself must skip rows whose project is not live.
 */
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HookCore } from '@core/primitives/hooks/api/hookable';
import { createSearchService, type SearchService } from './search-service';

describe('SearchService: projects that are deleted or half deleted', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let service: SearchService;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    const sqlite = fixture.sqlite;
    sqlite.exec(`
      INSERT INTO projects (id, name) VALUES ('live', 'Alpha live');
      INSERT INTO projects (id, name, deleted_at) VALUES ('tombstoned', 'Alpha tombstoned', '2026-12-03T00:00:00.000Z');
      INSERT INTO tasks (id, project_id, name, status, last_interacted_at) VALUES
        ('task-live', 'live', 'alpha-live-task', 'in_progress', '2026-12-01'),
        ('task-tombstoned', 'tombstoned', 'alpha-tombstoned-task', 'in_progress', '2026-12-02');
      INSERT INTO search_index (item_type, item_id, project_id, task_id, title, keywords) VALUES
        ('project', 'live', NULL, NULL, 'Alpha live', ''),
        ('project', 'tombstoned', NULL, NULL, 'Alpha tombstoned', ''),
        ('task', 'task-live', 'live', NULL, 'alpha-live-task', ''),
        ('task', 'task-tombstoned', 'tombstoned', NULL, 'alpha-tombstoned-task', ''),
        ('task', 'task-purged', 'purged', NULL, 'alpha-purged-task', ''),
        ('conversation', 'conversation-tombstoned', 'tombstoned', 'task-tombstoned', 'alpha chat', '');
    `);
    service = createSearchService({
      db: fixture.db,
      sqlite,
      tasks: new HookCore(() => {}),
      acquireWorkspaceRuntime: async () => null,
      searchFileSearchRoot: async () => [],
      getSearchExclusions: async () => [],
    });
  });

  afterEach(() => fixture.close());

  const ids = (items: { id: string }[]) => items.map((item) => item.id);

  it('finds only tasks and projects of live projects', async () => {
    expect(ids(await service.searchEntities({ kind: 'task', query: 'alpha' }))).toEqual([
      'task-live',
    ]);
    expect(ids(await service.searchEntities({ kind: 'project', query: 'alpha' }))).toEqual([
      'live',
    ]);
    expect(
      await service.searchEntities({
        kind: 'conversation',
        query: 'alpha',
        context: { projectId: 'tombstoned', taskId: 'task-tombstoned' },
      })
    ).toEqual([]);
  });

  it('lists only tasks of live projects as recents', async () => {
    expect(ids(await service.searchEntities({ kind: 'task', query: '' }))).toEqual(['task-live']);
  });
});
