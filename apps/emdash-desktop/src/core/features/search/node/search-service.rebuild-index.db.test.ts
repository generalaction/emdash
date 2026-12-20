/**
 * The legacy import runs against the live database after boot. It clears the tables, the
 * index included, and inserts the imported records directly, so no entity event indexes
 * them: typed palette search missed imported projects, tasks and conversations until the
 * next launch rebuilt the index. `rebuildIndex()` replaces the index with the current
 * records, and main calls it once an import has finished.
 */
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { createSearchService, type SearchService } from './search-service';

describe('SearchService: rebuilding the index', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let service: SearchService;

  const context = { projectId: 'project-1', taskId: 'task-1' };

  beforeEach(async () => {
    // Nothing below is indexed by an event: keep the fixture off the global event buses.
    vi.spyOn(conversationEvents, 'on').mockImplementation(() => () => {});
    vi.spyOn(projectEvents, 'on').mockImplementation(() => () => {});
    fixture = await openFixture('empty');
    service = createSearchService({
      db: fixture.db,
      sqlite: fixture.sqlite,
      tasks: { on: vi.fn() },
      acquireWorkspaceRuntime: async () => null,
      searchFileSearchRoot: async () => [],
      getSearchExclusions: async () => [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fixture.close();
  });

  /** Writes records the way the import does: straight into the tables. */
  function writeRecords() {
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name) VALUES ('project-1', 'Zephyr repo');
      INSERT INTO tasks (id, project_id, name, status)
        VALUES ('task-1', 'project-1', 'Quasar refactor', 'in_progress');
      INSERT INTO conversations (id, project_id, task_id, title, location)
        VALUES ('conversation-1', 'project-1', 'task-1', 'Nebula chat', 'local');
    `);
  }

  const ids = async (kind: 'task' | 'project' | 'conversation', query: string) =>
    (await service.searchEntities({ kind, query, context })).map((item) => item.id);

  const indexed = () =>
    fixture.sqlite
      .prepare(`SELECT item_type, item_id, title FROM search_index ORDER BY item_type, item_id`)
      .all();

  const currentRecords = [
    { item_type: 'conversation', item_id: 'conversation-1', title: 'Nebula chat' },
    { item_type: 'project', item_id: 'project-1', title: 'Zephyr repo' },
    { item_type: 'task', item_id: 'task-1', title: 'Quasar refactor' },
  ];

  it('indexes records that were written without entity events', async () => {
    // Boot runs before an import can start, while there is nothing to backfill yet.
    service.initialize();
    writeRecords();
    expect(await ids('task', 'Quasar')).toEqual([]);

    service.rebuildIndex();

    expect(await ids('task', 'Quasar')).toEqual(['task-1']);
    expect(await ids('project', 'Zephyr')).toEqual(['project-1']);
    expect(await ids('conversation', 'Nebula')).toEqual(['conversation-1']);
  });

  it('replaces what is already indexed instead of adding to it', () => {
    writeRecords();
    // An outdated row, its duplicate, and a row whose record is gone.
    fixture.sqlite.exec(`
      INSERT INTO search_index (item_type, item_id, project_id, task_id, title, keywords) VALUES
        ('task', 'task-1', 'project-1', NULL, 'Quasar draft', ''),
        ('task', 'task-1', 'project-1', NULL, 'Quasar draft', ''),
        ('task', 'task-gone', 'project-1', NULL, 'Quasar leftover', '');
    `);

    service.rebuildIndex();

    expect(indexed()).toEqual(currentRecords);
  });

  it('keeps the previous index when the rebuild fails', () => {
    writeRecords();
    service.rebuildIndex();
    const insert = vi.fn(() => {
      throw new Error('Simulated insert failure');
    });
    const prepare = fixture.sqlite.prepare.bind(fixture.sqlite);
    const failure = vi.spyOn(fixture.sqlite, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      // Fails inside the rebuild, after it has deleted the previous rows.
      if (/INSERT INTO search_index/i.test(sql)) statement.run = insert;
      return statement;
    });

    expect(() => service.rebuildIndex()).not.toThrow();
    failure.mockRestore();

    expect(insert).toHaveBeenCalled();
    expect(indexed()).toEqual(currentRecords);
  });

  it('happens only on request: initialize() leaves a populated index alone', () => {
    writeRecords();
    fixture.sqlite.exec(`
      INSERT INTO search_index (item_type, item_id, project_id, task_id, title, keywords)
        VALUES ('task', 'task-1', 'project-1', NULL, 'Quasar refactor', '');
    `);

    service.initialize();

    expect(indexed()).toEqual([{ item_type: 'task', item_id: 'task-1', title: 'Quasar refactor' }]);
  });
});
