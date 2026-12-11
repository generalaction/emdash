import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { encodeResourceUri, hostFileRef } from '@emdash/core/primitives/path/api';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { createController } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import { contentSearchRuntimeContract } from '../api';
import { createSearchService } from './search-service';

const mocks = vi.hoisted(() => ({
  fileSearch: vi.fn(),
  prepare: vi.fn(),
  workspaceGet: vi.fn(),
  getSearchExclusions: vi.fn(),
  warn: vi.fn(),
}));

vi.mock(import('@emdash/shared/logger'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    log: { ...actual.log, info: vi.fn(), warn: mocks.warn },
  };
});

vi.mock('@core/features/conversations/api/node/conversation-events', () => ({
  conversationEvents: { on: vi.fn() },
}));

vi.mock('@core/features/projects/api/node/project-events', () => ({
  projectEvents: { on: vi.fn() },
}));

describe('SearchService runtime file search', () => {
  const root = hostPathFromNative('/repo');
  const rootRef = hostFileRef(LOCAL_HOST_REF, root);
  const relativePath = portablePath('src/index.ts');
  const hit = {
    resource: encodeResourceUri(
      hostFileRef(LOCAL_HOST_REF, hostPathFromNative('/repo/src/index.ts'))
    ),
    relativePath,
    filename: 'index.ts',
  };
  const searchService = createSearchService({
    db: {} as never,
    sqlite: { prepare: mocks.prepare } as never,
    acquireWorkspaceRuntime: mocks.workspaceGet,
    searchFileSearchRoot: mocks.fileSearch,
    getSearchExclusions: mocks.getSearchExclusions,
    tasks: { on: vi.fn() } as never,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.workspaceGet.mockReturnValue({
      identity: { host: LOCAL_HOST_REF },
      client: { fileSearch: { searchPaths: vi.fn() } },
      files: { root },
    });
    mocks.fileSearch.mockResolvedValue([hit]);
    mocks.getSearchExclusions.mockResolvedValue(['dist']);
  });

  it('delegates path search to the resolved workspace runtime', async () => {
    await expect(searchService.searchFiles('workspace-1', 'index', 25)).resolves.toEqual([hit]);
    expect(mocks.fileSearch).toHaveBeenCalledWith(
      expect.objectContaining({ searchPaths: expect.any(Function) }),
      rootRef,
      'index',
      25
    );
  });

  it('relays progressive content search through the resolved workspace runtime', async () => {
    const progressGate = deferred<void>();
    let didStartSearch = false;
    const files = [
      {
        path: portablePath('src/index.ts'),
        matches: [
          {
            lineNumber: 4,
            previewText: 'const test = true;',
            locations: [
              {
                sourceRange: { startColumn: 7, endColumn: 11 },
                previewRange: { startColumn: 7, endColumn: 11 },
              },
            ],
          },
        ],
      },
    ];
    const upstream = createTestWire(
      contentSearchRuntimeContract,
      createController(contentSearchRuntimeContract, {
        searchContent: {
          run: async (input, context) => {
            didStartSearch = true;
            expect(input).toEqual({ root, query: 'test', limit: 25, exclusions: ['dist'] });
            await progressGate.promise;
            context.progress({ files });
            return ok({ files, complete: true });
          },
        },
      })
    );
    mocks.workspaceGet.mockResolvedValue({
      client: { fileSearch: upstream.client },
      files: { root },
    });
    const progress: unknown[] = [];

    try {
      const result = searchService.searchContent(
        { workspaceId: 'workspace-1', query: 'test', limit: 25 },
        {
          jobId: 'desktop-search-1',
          signal: new AbortController().signal,
          progress: (update) => progress.push(update),
        }
      );
      await vi.waitFor(() => expect(didStartSearch).toBe(true));
      progressGate.resolve();

      await expect(result).resolves.toEqual(ok({ files, complete: true }));
      expect(progress).toEqual([{ files }]);
    } finally {
      await upstream.dispose();
    }
  });
});

describe('SearchService palette entity search', () => {
  it('re-titles an indexed project when it is renamed', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE VIRTUAL TABLE search_index USING fts5(
        item_type,
        item_id UNINDEXED,
        project_id UNINDEXED,
        task_id UNINDEXED,
        title,
        keywords,
        tokenize = 'trigram case_sensitive 0'
      );
      -- Results are limited to live projects.
      CREATE TABLE projects (id TEXT PRIMARY KEY, deleted_at TEXT);
      INSERT INTO projects VALUES ('project-1', NULL);
      INSERT INTO search_index VALUES
        ('project', 'project-1', NULL, NULL, 'Old project', '/repo/old');
    `);
    const service = createSearchService({
      db: {} as never,
      sqlite,
      acquireWorkspaceRuntime: mocks.workspaceGet,
      searchFileSearchRoot: mocks.fileSearch,
      getSearchExclusions: mocks.getSearchExclusions,
      tasks: { on: vi.fn() } as never,
    });

    try {
      service.initialize();
      const onRenamed = vi
        .mocked(projectEvents.on)
        .mock.calls.find(([name]) => name === 'project:renamed')?.[1] as
        | ((projectId: string, name: string) => void)
        | undefined;
      expect(onRenamed).toBeDefined();
      onRenamed?.('project-1', 'Fresh project');

      await expect(
        service.searchEntities({ kind: 'project', query: 'fresh', context: {} })
      ).resolves.toEqual([expect.objectContaining({ id: 'project-1', title: 'Fresh project' })]);
      await expect(
        service.searchEntities({ kind: 'project', query: 'old project', context: {} })
      ).resolves.toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it('returns kind-filtered candidates for one-character queries', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE VIRTUAL TABLE search_index USING fts5(
        item_type,
        item_id UNINDEXED,
        project_id UNINDEXED,
        task_id UNINDEXED,
        title,
        keywords,
        tokenize = 'trigram case_sensitive 0'
      );
      -- Results are limited to live projects.
      CREATE TABLE projects (id TEXT PRIMARY KEY, deleted_at TEXT);
      INSERT INTO projects VALUES ('project-1', NULL);
      CREATE TABLE conversations (id TEXT PRIMARY KEY, task_id TEXT, untracked_at TEXT);
      INSERT INTO conversations VALUES ('conversation-1', 'task-1', NULL);
      INSERT INTO search_index VALUES
        ('task', 'task-1', 'project-1', NULL, 'Theme task', 'THEME-123'),
        ('project', 'project-1', NULL, NULL, 'Theme project', '/repo/theme'),
        ('conversation', 'conversation-1', 'project-1', 'task-1', 'Theme chat', '');
    `);
    const service = createSearchService({
      db: {} as never,
      sqlite,
      acquireWorkspaceRuntime: mocks.workspaceGet,
      searchFileSearchRoot: mocks.fileSearch,
      getSearchExclusions: mocks.getSearchExclusions,
      tasks: { on: vi.fn() } as never,
    });

    try {
      await expect(
        service.searchEntities({
          kind: 'task',
          query: 't',
          context: { projectId: 'project-1' },
        })
      ).resolves.toEqual([
        {
          kind: 'task',
          id: 'task-1',
          projectId: 'project-1',
          taskId: null,
          title: 'Theme task',
          subtitle: 'THEME-123',
          score: 0,
        },
      ]);
      await expect(
        service.searchEntities({
          kind: 'task',
          query: 'tt',
          context: { projectId: 'project-1' },
        })
      ).resolves.toEqual([
        {
          kind: 'task',
          id: 'task-1',
          projectId: 'project-1',
          taskId: null,
          title: 'Theme task',
          subtitle: 'THEME-123',
          score: 0,
        },
      ]);
      await expect(
        service.searchEntities({
          kind: 'project',
          query: 't',
          context: { projectId: 'project-1' },
        })
      ).resolves.toEqual([
        {
          kind: 'project',
          id: 'project-1',
          projectId: null,
          taskId: null,
          title: 'Theme project',
          subtitle: '/repo/theme',
          score: 0,
        },
      ]);
      await expect(
        service.searchEntities({
          kind: 'conversation',
          query: 't',
          context: { projectId: 'project-1', taskId: 'task-1' },
        })
      ).resolves.toEqual([
        {
          kind: 'conversation',
          id: 'conversation-1',
          projectId: 'project-1',
          taskId: 'task-1',
          title: 'Theme chat',
          subtitle: '',
          score: 0,
        },
      ]);
      await expect(
        service.searchEntities({
          kind: 'conversation',
          query: 't',
          context: { taskId: 'other-task' },
        })
      ).resolves.toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
