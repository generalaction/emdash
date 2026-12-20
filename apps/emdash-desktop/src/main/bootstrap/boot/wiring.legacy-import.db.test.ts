// The onboarding import runs against the live database after boot. It clears the tables, the
// palette search index included, and inserts the imported rows without entity events, so the
// wired import has to reindex them. It did not: typed search missed imported projects, tasks
// and conversations until the next launch rebuilt the index.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFixture } from '@tooling/utils/db';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { createSearchService } from '@core/features/search/node/search-service';
import {
  runLegacyPort,
  type LegacyPortStatus,
  type RunLegacyPortOptions,
} from '@main/db/legacy-port/service';
import { createDesktopWireOptions } from './wiring';

type ImportInput = Pick<RunLegacyPortOptions, 'sources'>;

const legacyPort = vi.hoisted(() => ({ run: async (_input: ImportInput): Promise<void> => {} }));

// The real controller reads Electron's userData path and the app database singleton. This one
// runs the same import against the fixture.
vi.mock('@main/db/legacy-port/controller', () => ({
  legacyPortOperations: {
    runImport: async (input: ImportInput) => {
      await legacyPort.run(input);
      return { success: true };
    },
  },
}));

describe('legacy import wiring over a real database', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let directory: string;
  let status: LegacyPortStatus | null;

  beforeEach(async () => {
    // The import emits no entity events: keep the search service off the global event buses.
    vi.spyOn(conversationEvents, 'on').mockImplementation(() => () => {});
    vi.spyOn(projectEvents, 'on').mockImplementation(() => () => {});
    fixture = await openFixture('empty');
    directory = mkdtempSync(join(tmpdir(), 'emdash-import-search-'));
    const legacy = new Database(join(directory, 'emdash.db'));
    // Relevant columns from v0.
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, name TEXT, path TEXT, base_ref TEXT, is_remote INTEGER,
        created_at TEXT, updated_at TEXT
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, project_id TEXT, name TEXT, branch TEXT, path TEXT, status TEXT,
        use_worktree INTEGER, created_at TEXT, updated_at TEXT
      );
      CREATE TABLE conversations (
        id TEXT PRIMARY KEY, task_id TEXT, title TEXT, provider TEXT, created_at TEXT,
        updated_at TEXT
      );
      INSERT INTO projects VALUES
        ('old-project', 'Zephyr repo', '/home/robin/repo', 'main', 0, '2026-01-01', '2026-01-01');
      INSERT INTO tasks VALUES
        ('old-task', 'old-project', 'Quasar refactor', 'feature/old', '/home/robin/worktrees/old',
         'idle', 1, '2026-01-01', '2026-01-01');
      INSERT INTO conversations VALUES
        ('old-conversation', 'old-task', 'Nebula chat', 'codex', '2026-01-01', '2026-01-01');
    `);
    legacy.close();
    status = null;
    legacyPort.run = ({ sources }) =>
      runLegacyPort(directory, {
        appDb: fixture.sqlite,
        sources,
        stateStore: {
          getStatus: async () => status,
          setStatus: async (next) => {
            status = next;
          },
        },
      });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fixture.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('finds imported projects, tasks and conversations without a relaunch', async () => {
    const search = createSearchService({
      db: fixture.db,
      sqlite: fixture.sqlite,
      tasks: { on: vi.fn() },
      acquireWorkspaceRuntime: async () => null,
      searchFileSearchRoot: async () => [],
      getSearchExclusions: async () => [],
    });
    // Boot backfills the index before the renderer can start an import.
    search.initialize();
    const { legacyPortOperations } = createDesktopWireOptions(
      {} as never,
      { github: {}, search } as never,
      { clients: { hostDependencies: {} } } as never
    );

    await expect(legacyPortOperations.runImport({ sources: ['v0'] })).resolves.toEqual({
      success: true,
    });
    expect(status).toBe('completed');

    const context = { projectId: 'old-project', taskId: 'old-task' };
    const ids = async (kind: 'task' | 'project' | 'conversation', query: string) =>
      (await search.searchEntities({ kind, query, context })).map((item) => item.id);
    expect(await ids('task', 'Quasar')).toEqual(['old-task']);
    expect(await ids('project', 'Zephyr')).toEqual(['old-project']);
    expect(await ids('conversation', 'Nebula')).toEqual(['old-conversation']);
  });
});
