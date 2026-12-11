/**
 * Deleting a conversation against a reachable host untracks its row (`untracked_at` set)
 * but keeps its task link. Recents read the conversations table directly and the backfill
 * copies it into the index, so both must skip untracked rows like every other live read.
 */
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { HookCore } from '@core/primitives/hooks/api/hookable';
import { createSearchService, type SearchService } from './search-service';

describe('SearchService: deleted conversations', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let service: SearchService;

  const context = { projectId: 'p1', taskId: 't1' };

  beforeEach(async () => {
    // Populate the index without subscribing the fixture to global event buses.
    vi.spyOn(conversationEvents, 'on').mockImplementation(() => () => {});
    vi.spyOn(projectEvents, 'on').mockImplementation(() => () => {});
    fixture = await openFixture('empty');
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name) VALUES ('p1', 'Proj');
      INSERT INTO tasks (id, project_id, name, status, last_interacted_at)
        VALUES ('t1', 'p1', 'task-one', 'in_progress', '2026-12-01');
      INSERT INTO conversations (id, project_id, task_id, title, location, last_session_activity_at)
        VALUES
          ('conv-live', 'p1', 't1', 'Live chat', 'local', '2026-12-01'),
          ('conv-deleted', 'p1', 't1', 'Deleted chat', 'local', '2026-12-05');
    `);
    service = createSearchService({
      db: fixture.db,
      sqlite: fixture.sqlite,
      tasks: new HookCore(() => {}),
      acquireWorkspaceRuntime: async () => null,
      searchFileSearchRoot: async () => [],
      getSearchExclusions: async () => [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fixture.close();
  });

  const ids = (items: { id: string }[]) => items.map((item) => item.id);
  const untrackDeleted = () =>
    createConversationRegistry(fixture.db).untrack(['conv-deleted'], '2026-12-06T00:00:00.000Z');

  it('lists only live conversations as recents', async () => {
    service.initialize();
    untrackDeleted();

    expect(ids(await service.searchEntities({ kind: 'conversation', query: '', context }))).toEqual(
      ['conv-live']
    );
  });

  it('skips stale conversation hits in a populated index without hiding other entity kinds', async () => {
    service.initialize();
    untrackDeleted();
    fixture.sqlite.exec(`
      INSERT INTO search_index (item_type, item_id, project_id, task_id, title, keywords)
        VALUES ('conversation', 'conv-missing', 'p1', 't1', 'Missing chat', '');
    `);

    expect(ids(await service.searchEntities({ kind: 'task', query: 'task', context }))).toEqual([
      't1',
    ]);
    expect(ids(await service.searchEntities({ kind: 'project', query: 'proj', context }))).toEqual([
      'p1',
    ]);
    expect(
      ids(await service.searchEntities({ kind: 'conversation', query: 'chat', context }))
    ).toEqual(['conv-live']);
  });

  it('fills the requested page even when untracked matches rank first', async () => {
    fixture.sqlite.exec(`
      INSERT INTO conversations (id, project_id, task_id, title, location) VALUES
        ('stale-a', 'p1', 't1', 'Live', 'local'),
        ('stale-b', 'p1', 't1', 'Live B', 'local'),
        ('stale-c', 'p1', 't1', 'Live C', 'local'),
        ('conv-live-two', 'p1', 't1', 'Live chat two', 'local');
    `);
    service.initialize();
    createConversationRegistry(fixture.db).untrack(['stale-a', 'stale-b', 'stale-c'], '2026-12-06');

    const hits = await service.searchEntities({
      kind: 'conversation',
      query: 'live',
      context,
      limit: 2,
    });
    expect(ids(hits)).toEqual(['conv-live', 'conv-live-two']);
  });

  it('does not backfill untracked conversations into the index', async () => {
    untrackDeleted();
    service.initialize();

    const indexed = fixture.sqlite
      .prepare(`SELECT item_id FROM search_index WHERE item_type = 'conversation'`)
      .all();
    expect(indexed).toEqual([{ item_id: 'conv-live' }]);
    expect(
      await service.searchEntities({ kind: 'conversation', query: 'deleted', context })
    ).toEqual([]);
  });
});
