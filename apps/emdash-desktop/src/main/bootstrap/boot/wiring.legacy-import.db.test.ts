// The onboarding import runs against the live database after boot. It clears the tables, the
// palette search index and the settings included, and inserts the imported rows without entity
// events, so the wired import has to refresh everything the main process derived from the old
// rows. It did not: until the next launch, typed search missed imported projects, tasks and
// conversations, the sidebar kept the replaced projects and tasks, and the replaced settings
// stayed in force. Reloading the renderer did not help, as the stale state is in the main process.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScope } from '@emdash/shared/concurrency';
import { flushStateTurn, observe, peek, remote, whenReady } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { openFixture } from '@tooling/utils/db';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { projectsWireContract } from '@core/features/projects/api';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import { createProjectsWireController } from '@core/features/projects/node/wire-controller';
import { createSearchService } from '@core/features/search/node/search-service';
import { tasksWireContract } from '@core/features/tasks/api';
import { getTasks } from '@core/features/tasks/node/operations/getTasks';
import { TaskListService } from '@core/features/tasks/node/task-list-service';
import { createTasksWireController } from '@core/features/tasks/node/wire-controller';
import { projectWorkspacesContract } from '@core/features/workspaces/api';
import { createWorkspaceRegistry } from '@core/features/workspaces/api/node/registry';
import { createProjectWorkspacesWireController } from '@core/features/workspaces/node/project-wire-controllers';
import {
  appSettingsContributions,
  getDefaultForKey,
} from '@core/manifests/node/settings-contributions';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { createAppSettingsService } from '@core/services/settings/node';
import { createProviderOverrideSettings } from '@core/services/settings/node/provider-settings-service';
import {
  resetCoreServiceInstancesForTests,
  setCoreServiceInstances,
} from '@main/bootstrap/core/service-instances';
import { initializeDatabase } from '@main/db/initialize';
import { resetAppDbForTests, setAppDb } from '@main/db/instance';
import { createDesktopWireOptions } from './wiring';

const reattachHosts = vi.fn(async () => {});
const host = vi.hoisted(() => ({
  userData: '',
  setTheme: vi.fn(),
  setTrayVisible: vi.fn(),
}));

// The import controller reads the profile directory from Electron.
vi.mock('electron', () => ({ app: { getPath: () => host.userData } }));
vi.mock('@main/host/window', () => ({ applyNativeTheme: host.setTheme }));
vi.mock('@main/host/tray', () => ({ setTrayVisible: host.setTrayVisible }));
vi.mock('@main/host/browser/browser-profile-session', () => ({
  setBrowserCorsRelaxationSettings: vi.fn(),
}));
vi.mock('@main/host/browser/browser-webcontents-registry', () => ({
  browserWebContentsRegistry: { setKeyboardSettings: vi.fn() },
}));
vi.mock('@main/host/browser/controller', () => ({ browserOperations: {} }));
vi.mock('@main/host/updates/controller-operations', () => ({ updateOperations: {} }));
vi.mock('@main/core/app/controller', () => ({ appOperations: {} }));
vi.mock('@main/core/app/persist-terminal-attachment', () => ({ terminalFileSources: {} }));

function insertProject(sqlite: Database.Database, id: string, name: string, taskName: string) {
  sqlite
    .prepare(
      `INSERT INTO workspaces (id, type, kind, location, path)
       VALUES (?, 'local', 'repository', 'local', ?)`
    )
    .run(`${id}-workspace`, `/home/robin/${id}`);
  sqlite
    .prepare(
      `INSERT INTO projects (id, name, base_ref, repository_workspace_id)
       VALUES (?, ?, 'main', ?)`
    )
    .run(id, name, `${id}-workspace`);
  sqlite
    .prepare(
      `INSERT INTO tasks (id, project_id, name, status, workspace_id)
       VALUES (?, ?, ?, 'todo', ?)`
    )
    .run(`${id}-task`, id, taskName, `${id}-workspace`);
}

function insertSettings(sqlite: Database.Database, settings: Record<string, unknown>) {
  const insert = sqlite.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(settings)) insert.run(key, JSON.stringify(value));
}

function seedV0(directory: string): void {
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
}

async function seedBeta(directory: string): Promise<void> {
  const beta = new Database(join(directory, 'emdash3.db'));
  await initializeDatabase(beta);
  insertProject(beta, 'beta-project', 'Beta repo', 'Beta task');
  insertSettings(beta, {
    theme: 'emdark',
    tasks: { autoTrustWorktrees: false },
    interface: { showTrayIcon: false },
    providerConfigs: { codex: { extraArgs: '--from-beta' } },
  });
  beta.close();
}

describe('legacy import wiring over a real database', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let directory: string;

  beforeEach(async () => {
    // The import emits no entity events: keep the search service off the global event buses.
    vi.spyOn(conversationEvents, 'on').mockImplementation(() => () => {});
    vi.spyOn(projectEvents, 'on').mockImplementation(() => () => {});
    reattachHosts.mockReset();
    host.setTheme.mockClear();
    host.setTrayVisible.mockClear();
    fixture = await openFixture('empty');
    setAppDb(fixture);
    directory = mkdtempSync(join(tmpdir(), 'emdash-import-wiring-'));
    host.userData = directory;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetCoreServiceInstancesForTests();
    resetAppDbForTests();
    fixture.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function createSearch() {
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
    return search;
  }

  /** The services as boot leaves them: settings cached, and the real import wired to them. */
  async function boot() {
    const search = createSearch();
    const appSettings = createAppSettingsService({
      db: fixture.db,
      contributions: appSettingsContributions,
    });
    const providerSettings = createProviderOverrideSettings(fixture.db);
    setCoreServiceInstances({ appSettings, providerSettings, promptLibrary: {} } as never);
    await appSettings.initialize();
    await providerSettings.getAll();
    const { legacyPortOperations } = createDesktopWireOptions(
      { appSettings } as never,
      { github: {}, hostAttachments: { reattachHosts }, search, providerSettings } as never,
      { clients: { hostDependencies: {} } } as never
    );
    return { appSettings, legacyPortOperations, providerSettings, search };
  }

  /** The real live queries, held warm by a subscriber as the onboarding window holds them. */
  async function openLiveQueries() {
    const { db } = fixture;
    const taskSessions = { getTask: () => undefined, getPersistData: () => undefined } as never;
    const service = { getTasks: (projectId?: string) => getTasks(db, projectId) } as never;
    const projects = createProjectsWireController({ db } as never);
    const tasks = createTasksWireController({
      db,
      service,
      taskList: new TaskListService({
        taskService: service,
        taskSessions,
        workspaces: createWorkspaceRegistry(db),
      }),
      telemetry: {} as never,
    });
    const workspaces = createProjectWorkspacesWireController({ db, taskSessions } as never);
    const wires = {
      projects: createTestWire(projectsWireContract, projects.impl),
      tasks: createTestWire(tasksWireContract, tasks.impl),
      workspaces: createTestWire(projectWorkspacesContract, workspaces.controller),
    };
    const scope = createScope({ label: 'legacy-import-live-queries' });
    const projectList = remote(
      projectsWireContract.projectList,
      wires.projects.client.projectList,
      { scope }
    )(undefined).states.list;
    const taskLists = remote(tasksWireContract.taskList, wires.tasks.client.taskList, { scope });
    const taskStats = remote(tasksWireContract.taskStats, wires.tasks.client.taskStats, { scope });
    const groups = remote(
      projectWorkspacesContract.workspaceGroups,
      wires.workspaces.client.workspaceGroups,
      { scope }
    )({ hostKey: 'local' }).states.list;
    const lists = {
      stale: taskLists({ projectId: 'stale' }).states.list,
      imported: taskLists({ projectId: 'old-project' }).states.list,
    };
    const stats = {
      stale: taskStats({ projectId: 'stale' }).states.stats,
      imported: taskStats({ projectId: 'old-project' }).states.stats,
    };
    for (const state of [
      projectList,
      groups,
      lists.stale,
      lists.imported,
      stats.stale,
      stats.imported,
    ]) {
      observe<unknown>(state, () => {}, { scope });
      await whenReady<unknown>(state, { scope });
    }
    return {
      read: () => ({
        projects: peek(projectList)
          ?.projects.map((project) => project.name)
          .sort(),
        groups: peek(groups)?.groups.map((group) => group.project.name),
        staleTasks: peek(lists.stale)?.tasks.map((task) => task.name),
        importedTasks: peek(lists.imported)?.tasks.map((task) => task.name),
        staleStats: Object.keys(peek(stats.stale)?.workspaceById ?? {}).length,
        importedStats: Object.keys(peek(stats.imported)?.workspaceById ?? {}).length,
      }),
      async dispose() {
        await scope.dispose();
        for (const wire of Object.values(wires)) await wire.dispose();
        await projects.dispose();
        await tasks.dispose();
        await workspaces.dispose();
      },
    };
  }

  function seedStaleDestination() {
    insertProject(fixture.sqlite, 'stale', 'Stale project', 'Stale task');
    insertSettings(fixture.sqlite, {
      theme: 'emlight',
      tasks: { autoGenerateName: false },
      files: { searchExclude: ['stale-only'] },
      providerConfigs: { codex: { extraArgs: '--stale' } },
    });
  }

  const staleState = {
    projects: ['Stale project'],
    groups: ['Stale project'],
    staleTasks: ['Stale task'],
    importedTasks: [],
    staleStats: 1,
    importedStats: 0,
  };
  const emptyState = {
    projects: [],
    groups: [],
    staleTasks: [],
    importedTasks: [],
    staleStats: 0,
    importedStats: 0,
  };
  const v0State = {
    ...emptyState,
    projects: ['Zephyr repo'],
    groups: ['Zephyr repo'],
    importedTasks: ['Quasar refactor'],
    importedStats: 1,
  };

  it('finds imported projects, tasks and conversations without a relaunch', async () => {
    seedV0(directory);
    const { legacyPortOperations, search } = await boot();

    await expect(legacyPortOperations.runImport({ sources: ['v0'] })).resolves.toEqual({
      success: true,
    });
    expect((await legacyPortOperations.checkStatus()).portStatus).toBe('completed');

    const context = { projectId: 'old-project', taskId: 'old-task' };
    const ids = async (kind: 'task' | 'project' | 'conversation', query: string) =>
      (await search.searchEntities({ kind, query, context })).map((item) => item.id);
    expect(await ids('task', 'Quasar')).toEqual(['old-task']);
    expect(await ids('project', 'Zephyr')).toEqual(['old-project']);
    expect(await ids('conversation', 'Nebula')).toEqual(['old-conversation']);
  });

  it('renews the host attachments once the imported rows are committed', async () => {
    seedStaleDestination();
    seedV0(directory);
    const { legacyPortOperations } = await boot();
    const rows = () => fixture.sqlite.prepare('SELECT id FROM projects').pluck().all();
    reattachHosts.mockImplementation(async () => {
      expect(fixture.sqlite.inTransaction).toBe(false);
      expect(rows()).toEqual(['old-project']);
      // The backfill that registers the rows with their host only runs without this marker.
      expect(
        fixture.sqlite.prepare("SELECT key FROM kv WHERE key LIKE '%-backfill:%'").all()
      ).toEqual([]);
    });
    fixture.sqlite
      .prepare(
        "INSERT INTO kv (key, value) VALUES ('workspace-registry-backfill:local:local', '1')"
      )
      .run();

    await expect(legacyPortOperations.runImport({ sources: ['v0'] })).resolves.toEqual({
      success: true,
    });

    expect(reattachHosts).toHaveBeenCalledOnce();
  });

  it.each([
    { sources: ['v0'] as const, expected: v0State },
    {
      sources: ['v1-beta'] as const,
      expected: { ...emptyState, projects: ['Beta repo'], groups: ['Beta repo'] },
    },
    {
      sources: ['v0', 'v1-beta'] as const,
      expected: {
        ...v0State,
        projects: ['Beta repo', 'Zephyr repo'],
        groups: ['Beta repo', 'Zephyr repo'],
      },
    },
    { sources: [] as const, expected: emptyState },
  ])('refreshes the live queries after importing $sources', async ({ sources, expected }) => {
    seedStaleDestination();
    seedV0(directory);
    await seedBeta(directory);
    const { legacyPortOperations } = await boot();
    const live = await openLiveQueries();
    try {
      expect(live.read()).toEqual(staleState);

      await expect(legacyPortOperations.runImport({ sources: [...sources] })).resolves.toEqual({
        success: true,
      });

      await vi.waitFor(() => expect(live.read()).toEqual(expected));
    } finally {
      await live.dispose();
    }
  });

  describe('settings', () => {
    beforeEach(async () => {
      seedStaleDestination();
      seedV0(directory);
      await seedBeta(directory);
      writeFileSync(
        join(directory, 'settings.json'),
        JSON.stringify({ tasks: { autoGenerateName: true }, terminal: { fontFamily: 'Fira Code' } })
      );
    });

    it('serves the beta settings after importing the beta alone', async () => {
      const { appSettings, legacyPortOperations, providerSettings } = await boot();

      await legacyPortOperations.runImport({ sources: ['v1-beta'] });

      expect(await appSettings.get('theme')).toBe('emdark');
      expect(await appSettings.get('tasks')).toEqual({
        ...getDefaultForKey('tasks'),
        autoTrustWorktrees: false,
      });
      expect(await appSettings.get('files')).toEqual(getDefaultForKey('files'));
      expect((await providerSettings.getItem('codex'))?.extraArgs).toBe('--from-beta');
      expect(host.setTheme).toHaveBeenLastCalledWith('emdark');
      expect(host.setTrayVisible).toHaveBeenLastCalledWith(false);
    });

    it('merges the v0 settings into the beta ones, not into the replaced ones', async () => {
      const { appSettings, legacyPortOperations } = await boot();

      await legacyPortOperations.runImport({ sources: ['v0', 'v1-beta'] });

      const tasks = {
        ...getDefaultForKey('tasks'),
        autoGenerateName: true,
        autoTrustWorktrees: false,
      };
      expect(await appSettings.get('theme')).toBe('emdark');
      expect(await appSettings.get('tasks')).toEqual(tasks);
      expect((await appSettings.get('terminal')).fontFamily).toBe('Fira Code');
      // A relaunch reads the same values.
      const relaunched = createAppSettingsService({
        db: fixture.db,
        contributions: appSettingsContributions,
      });
      expect(await relaunched.get('tasks')).toEqual(tasks);
      expect(await relaunched.get('theme')).toBe('emdark');
    });

    it('merges the v0 settings into the defaults when only v0 is imported', async () => {
      writeFileSync(
        join(directory, 'settings.json'),
        JSON.stringify({ tasks: { autoTrustWorktrees: false } })
      );
      const { appSettings, legacyPortOperations } = await boot();

      await legacyPortOperations.runImport({ sources: ['v0'] });

      expect(await appSettings.get('theme')).toBe(getDefaultForKey('theme'));
      expect(await appSettings.get('tasks')).toEqual({
        ...getDefaultForKey('tasks'),
        autoTrustWorktrees: false,
      });
    });

    it('returns to the defaults when starting fresh', async () => {
      const { appSettings, legacyPortOperations, providerSettings } = await boot();
      const changed: string[] = [];
      appSettings.on('app-settings:changed', (key) => changed.push(key));

      await legacyPortOperations.runImport({ sources: [] });

      for (const key of ['theme', 'tasks', 'files'] as const) {
        expect(await appSettings.get(key)).toEqual(getDefaultForKey(key));
      }
      expect((await providerSettings.getItem('codex'))?.extraArgs).not.toBe('--stale');
      // Search exclusions and their remote mirror follow the change event.
      expect(changed).toContain('files');
      expect(host.setTheme).toHaveBeenLastCalledWith(getDefaultForKey('theme'));
    });
  });

  it.each([{ sources: ['v0'] as const }, { sources: [] as const }])(
    'leaves the live state alone when importing $sources rolls back',
    async ({ sources }) => {
      seedStaleDestination();
      seedV0(directory);
      fixture.sqlite.exec(`
        CREATE TRIGGER refuse_import BEFORE DELETE ON projects
        BEGIN SELECT RAISE(ABORT, 'simulated import failure'); END
      `);
      const { appSettings, legacyPortOperations, search } = await boot();
      const rebuildIndex = vi.spyOn(search, 'rebuildIndex');
      const live = await openLiveQueries();
      const poked = vi.fn();
      const unsubscribe = Object.values(appDbPokes).map((channel) =>
        channel.subscription().subscribe(poked)
      );
      try {
        await expect(legacyPortOperations.runImport({ sources: [...sources] })).resolves.toEqual({
          success: false,
          error: 'simulated import failure',
        });
        flushStateTurn();

        expect(poked).not.toHaveBeenCalled();
        expect(rebuildIndex).not.toHaveBeenCalled();
        expect(reattachHosts).not.toHaveBeenCalled();
        expect(live.read()).toEqual(staleState);
        expect(await appSettings.get('theme')).toBe('emlight');
        expect((await appSettings.get('files')).searchExclude).toEqual(['stale-only']);
        expect(host.setTheme).not.toHaveBeenCalled();
      } finally {
        for (const stop of unsubscribe) stop();
        await live.dispose();
      }
    }
  );
});
