// emdash3.db is the database the v1 beta wrote. It stopped receiving migrations when the app
// moved to emdash4.db, so it keeps the schema of migration 0006 or older: a project's folder is
// `projects.path` and there is no `workspaces` table. The import copied it by shared column
// names, which dropped every beta project's folder. These tests import a database built from
// the migrations the beta shipped.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFixture, type FixtureDb } from '@tooling/utils/db';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schema from '@core/services/app-db/node/schema';
import { initializeDatabase } from '@main/db/initialize';
import { resetAppDbForTests, setAppDb } from '@main/db/instance';
import journal from '@root/drizzle/meta/_journal.json';
import { legacyPortOperations } from './controller';
import { deleteProjectsById } from './destination-cleanup';
import { gitRemoteIdentityKeys, localProjectIdentityKey } from './legacy-source/project-identity';
import { runLegacyPort, type LegacyPortStatus, type RunLegacyPortOptions } from './service';

const migrationSql = import.meta.glob('@root/drizzle/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const electron = vi.hoisted(() => ({ userData: '' }));

// The controller reads the profile directory from Electron.
vi.mock('electron', () => ({ app: { getPath: () => electron.userData } }));

const LAST_BETA_MIGRATION = '0006_bumpy_gamma_corps';
const SHARED_PATH = '/home/robin/shared';
const WIDGETS_REMOTE = 'git@github.com:acme/widgets.git';

/** Applies the migrations a beta build shipped and records them the way its runner did. */
function createBetaDatabase(file: string, lastMigration: string): Database.Database {
  const beta = new Database(file);
  beta.exec(`
    CREATE TABLE __drizzle_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL, created_at NUMERIC
    )
  `);
  for (const entry of journal.entries) {
    const key = Object.keys(migrationSql).find((candidate) => candidate.includes(entry.tag));
    if (!key) throw new Error(`Missing migration SQL: ${entry.tag}`);
    const sql = migrationSql[key];
    for (const statement of sql.split('--> statement-breakpoint')) {
      if (statement.trim()) beta.exec(statement.trim());
    }
    beta
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run(createHash('sha256').update(sql).digest('hex'), entry.when);
    if (entry.tag === lastMigration) return beta;
  }
  throw new Error(`Unknown migration: ${lastMigration}`);
}

function seedBetaDatabase(directory: string): void {
  const beta = createBetaDatabase(join(directory, 'emdash3.db'), LAST_BETA_MIGRATION);
  beta.exec(`
    INSERT INTO ssh_connections (id, name, host, port, username)
      VALUES ('beta-ssh', 'Beta host', 'beta.example.test', 22, 'robin');
    INSERT INTO projects (id, name, path, workspace_provider, base_ref, ssh_connection_id)
      VALUES
        ('beta-local', 'Beta local', '/home/robin/beta-local', 'local', 'main', NULL),
        ('beta-shared', 'Beta shared', '${SHARED_PATH}', 'local', 'main', NULL),
        ('beta-clone', 'Beta clone', '/home/robin/beta-clone', 'local', 'main', NULL),
        ('beta-remote', 'Beta remote', '/srv/beta-remote', 'ssh', 'main', 'beta-ssh');
    INSERT INTO project_remotes (project_id, remote_name, remote_url)
      VALUES ('beta-clone', 'origin', 'https://github.com/acme/widgets.git');
    INSERT INTO tasks (id, project_id, name, status, source_branch, task_branch)
      VALUES
        ('beta-local-task', 'beta-local', 'Beta local task', 'in_progress',
         '{"type":"local","branch":"main"}', 'emdash/beta-local-task'),
        ('beta-local-direct', 'beta-local', 'Beta direct task', 'todo',
         '{"type":"local","branch":"main"}', NULL),
        ('beta-shared-task', 'beta-shared', 'Beta shared task', 'todo',
         '{"type":"local","branch":"main"}', 'emdash/beta-shared-task'),
        ('beta-clone-task', 'beta-clone', 'Beta clone task', 'todo',
         '{"type":"local","branch":"main"}', 'emdash/beta-clone-task'),
        ('beta-remote-task', 'beta-remote', 'Beta remote task', 'todo',
         '{"type":"local","branch":"main"}', 'emdash/beta-remote-task');
    INSERT INTO conversations (id, project_id, task_id, title, provider)
      VALUES
        ('beta-local-conversation', 'beta-local', 'beta-local-task', 'Beta local chat', 'claude'),
        ('beta-shared-conversation', 'beta-shared', 'beta-shared-task', 'Beta shared chat', 'codex'),
        ('beta-remote-conversation', 'beta-remote', 'beta-remote-task', 'Beta remote chat', 'codex');
    INSERT INTO messages (id, conversation_id, content, sender)
      VALUES ('beta-message', 'beta-local-conversation', 'hello', 'user');
    INSERT INTO terminals (id, project_id, task_id, name)
      VALUES
        ('beta-local-terminal', 'beta-local', 'beta-local-task', 'Terminal'),
        ('beta-shared-terminal', 'beta-shared', 'beta-shared-task', 'Terminal');
    INSERT INTO app_settings (key, value) VALUES ('theme', '"dark"');
    INSERT INTO kv (key, value) VALUES ('account:profile', '"beta-profile"');
    INSERT INTO app_secrets (key, secret) VALUES ('emdash-account-token', 'beta-token');
  `);
  beta.close();
}

function seedV0Database(directory: string): void {
  const legacy = new Database(join(directory, 'emdash.db'));
  // Relevant columns from v0.
  legacy.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT, path TEXT, git_remote TEXT, base_ref TEXT,
      is_remote INTEGER, created_at TEXT, updated_at TEXT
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
      ('v0-only', 'V0 only', '/home/robin/v0-only', NULL, 'main', 0, '2026-01-01', '2026-01-01'),
      ('v0-shared', 'V0 shared', '${SHARED_PATH}', NULL, 'main', 0, '2026-01-01', '2026-01-01'),
      ('v0-clone', 'V0 clone', '/home/robin/v0-clone', '${WIDGETS_REMOTE}', 'main', 0,
       '2026-01-01', '2026-01-01');
    INSERT INTO tasks VALUES
      ('v0-only-task', 'v0-only', 'V0 only task', 'feature/v0-only',
       '/home/robin/worktrees/v0-only', 'idle', 1, '2026-01-01', '2026-01-01'),
      ('v0-shared-task', 'v0-shared', 'V0 shared task', 'feature/v0-shared',
       '/home/robin/worktrees/v0-shared', 'idle', 1, '2026-01-01', '2026-01-01'),
      ('v0-clone-task', 'v0-clone', 'V0 clone task', 'feature/v0-clone',
       '/home/robin/worktrees/v0-clone', 'idle', 1, '2026-01-01', '2026-01-01');
    INSERT INTO conversations VALUES
      ('v0-only-conversation', 'v0-only-task', 'V0 chat', 'codex', '2026-01-01', '2026-01-01');
  `);
  legacy.close();
}

/** Destination state from before the import: a signed-in account and data the import replaces. */
function seedDestination(sqlite: Database.Database): void {
  sqlite.exec(`
    INSERT INTO app_secrets (key, secret) VALUES
      ('emdash-account-token', 'destination-token'),
      ('emdash-github-token', 'destination-github-token'),
      ('other-secret', 'discarded');
    INSERT INTO kv (key, value) VALUES
      ('account:profile', '"destination-profile"'),
      ('github:tokenSource', '"oauth"'),
      ('other-key', '"discarded"');
    INSERT INTO workspaces (id, type, kind, location, path)
      VALUES ('destination-workspace', 'local', 'repository', 'local', '/home/robin/destination');
    INSERT INTO projects (id, name, repository_workspace_id)
      VALUES ('destination-project', 'Destination project', 'destination-workspace');
  `);
}

type ProjectFolder = {
  id: string;
  kind: string | null;
  location: string | null;
  sshConnectionId: string | null;
  path: string | null;
};

function projectFolders(sqlite: Database.Database): ProjectFolder[] {
  return sqlite
    .prepare(
      `SELECT projects.id, workspaces.kind, workspaces.location,
              workspaces.ssh_connection_id AS sshConnectionId, workspaces.path
       FROM projects
       LEFT JOIN workspaces ON workspaces.id = projects.repository_workspace_id
       ORDER BY projects.id`
    )
    .all() as ProjectFolder[];
}

function localFolder(id: string, path: string): ProjectFolder {
  return { id, kind: 'repository', location: 'local', sshConnectionId: null, path };
}

const betaRemoteFolder: ProjectFolder = {
  id: 'beta-remote',
  kind: 'repository',
  location: 'remote',
  sshConnectionId: 'beta-ssh',
  path: '/srv/beta-remote',
};

type TaskFolder = { id: string; kind: string | null; path: string | null };

function taskFolders(sqlite: Database.Database, projectPrefix: string): TaskFolder[] {
  return sqlite
    .prepare(
      `SELECT tasks.id, workspaces.kind, workspaces.path FROM tasks
       LEFT JOIN workspaces ON workspaces.id = tasks.workspace_id
       WHERE tasks.project_id LIKE ? ORDER BY tasks.id`
    )
    .all(`${projectPrefix}%`) as TaskFolder[];
}

// Beta tasks recorded a branch but no folder: a task without its own branch works in the
// project folder, the others get a worktree row the app has yet to locate.
const betaTaskFolders: TaskFolder[] = [
  { id: 'beta-clone-task', kind: 'worktree', path: null },
  { id: 'beta-local-direct', kind: 'repository', path: '/home/robin/beta-local' },
  { id: 'beta-local-task', kind: 'worktree', path: null },
  { id: 'beta-remote-task', kind: 'worktree', path: null },
  { id: 'beta-shared-task', kind: 'worktree', path: null },
];

function ids(sqlite: Database.Database, table: string): string[] {
  return sqlite.prepare(`SELECT id FROM ${table} ORDER BY id`).pluck().all() as string[];
}

/**
 * `projects.repository_workspace_id`, `tasks.workspace_id` and `workspaces.parent_id` carry no
 * foreign key, so `foreign_key_check` does not see them: they are checked by hand.
 */
function expectSoundDatabase(sqlite: Database.Database): void {
  expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  expect(sqlite.pragma('integrity_check', { simple: true })).toBe('ok');
  expect(sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  const dangling = sqlite
    .prepare(
      `SELECT 'project' AS owner, id FROM projects
         WHERE repository_workspace_id IS NULL
            OR repository_workspace_id NOT IN (SELECT id FROM workspaces)
       UNION ALL
       SELECT 'task', id FROM tasks
         WHERE workspace_id IS NOT NULL AND workspace_id NOT IN (SELECT id FROM workspaces)
       UNION ALL
       SELECT 'workspace-parent', id FROM workspaces
         WHERE parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM workspaces)
       UNION ALL
       SELECT 'workspace-unused', id FROM workspaces
         WHERE id NOT IN (
           SELECT repository_workspace_id FROM projects WHERE repository_workspace_id IS NOT NULL
         )
           AND id NOT IN (SELECT workspace_id FROM tasks WHERE workspace_id IS NOT NULL)`
    )
    .all();
  expect(dangling).toEqual([]);
}

describe('importing the v1 beta database', () => {
  let fixture: FixtureDb;
  let directory: string;
  let status: LegacyPortStatus | null;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    seedDestination(fixture.sqlite);
    directory = mkdtempSync(join(tmpdir(), 'emdash-beta-import-'));
    status = null;
  });

  afterEach(() => {
    fixture.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function importLegacy(options: Pick<RunLegacyPortOptions, 'sources' | 'conflictChoices'>) {
    return runLegacyPort(directory, {
      ...options,
      appDb: fixture.sqlite,
      stateStore: {
        getStatus: async () => status,
        setStatus: async (next) => {
          status = next;
        },
      },
    });
  }

  function expectSignInPreserved(): void {
    expect(
      fixture.sqlite.prepare('SELECT key, secret FROM app_secrets ORDER BY key').all()
    ).toEqual([
      { key: 'emdash-account-token', secret: 'destination-token' },
      { key: 'emdash-github-token', secret: 'destination-github-token' },
    ]);
    expect(
      fixture.sqlite
        .prepare(
          `SELECT key, value FROM kv
           WHERE key IN ('account:profile', 'github:tokenSource', 'other-key') ORDER BY key`
        )
        .all()
    ).toEqual([
      { key: 'account:profile', value: '"destination-profile"' },
      { key: 'github:tokenSource', value: '"oauth"' },
    ]);
  }

  describe('on its own', () => {
    beforeEach(() => seedBetaDatabase(directory));

    it('keeps every beta project in its folder', async () => {
      await importLegacy({ sources: ['v1-beta'] });

      expect(status).toBe('kept-beta');
      expect(projectFolders(fixture.sqlite)).toEqual([
        localFolder('beta-clone', '/home/robin/beta-clone'),
        localFolder('beta-local', '/home/robin/beta-local'),
        betaRemoteFolder,
        localFolder('beta-shared', SHARED_PATH),
      ]);
      expect(taskFolders(fixture.sqlite, 'beta-')).toEqual(betaTaskFolders);
      expect(
        fixture.sqlite
          .prepare(
            `SELECT id, project_id AS projectId, task_id AS taskId, location,
                    ssh_connection_id AS sshConnectionId
             FROM conversations ORDER BY id`
          )
          .all()
      ).toEqual([
        {
          id: 'beta-local-conversation',
          projectId: 'beta-local',
          taskId: 'beta-local-task',
          location: 'local',
          sshConnectionId: null,
        },
        {
          id: 'beta-remote-conversation',
          projectId: 'beta-remote',
          taskId: 'beta-remote-task',
          location: 'remote',
          sshConnectionId: 'beta-ssh',
        },
        {
          id: 'beta-shared-conversation',
          projectId: 'beta-shared',
          taskId: 'beta-shared-task',
          location: 'local',
          sshConnectionId: null,
        },
      ]);
      expect(ids(fixture.sqlite, 'terminals')).toEqual([
        'beta-local-terminal',
        'beta-shared-terminal',
      ]);
      expect(ids(fixture.sqlite, 'ssh_connections')).toEqual(['beta-ssh']);
      expect(
        fixture.sqlite.prepare('SELECT project_id FROM project_remotes').pluck().all()
      ).toEqual(['beta-clone']);
      expect(fixture.sqlite.prepare('SELECT key, value FROM app_settings').all()).toEqual([
        { key: 'theme', value: '"dark"' },
      ]);
      expectSignInPreserved();
      expectSoundDatabase(fixture.sqlite);
    });

    it('imports the rows the app itself would have after upgrading that database', async () => {
      const upgradedPath = join(directory, 'upgraded-in-place.db');
      copyFileSync(join(directory, 'emdash3.db'), upgradedPath);
      const upgraded = await initializeDatabase(new Database(upgradedPath));

      await importLegacy({ sources: ['v1-beta'] });

      // Migration 0032 stamps the repository rows it creates with the current time, and the
      // import binds each task to a workspace, which the upgrade leaves unset.
      const queries = [
        'SELECT * FROM ssh_connections ORDER BY id',
        `SELECT id, type, kind, location, ssh_connection_id, parent_id, path, config
         FROM workspaces WHERE kind = 'repository' ORDER BY id`,
        'SELECT * FROM projects ORDER BY id',
        'SELECT * FROM project_remotes ORDER BY project_id, remote_name',
        `SELECT id, project_id, name, status, source_branch, task_branch, linked_issue,
                archived_at, created_at, updated_at, last_interacted_at, status_changed_at,
                is_pinned, type, automation_run_id, deleted_at
         FROM tasks ORDER BY id`,
        'SELECT * FROM conversations ORDER BY id',
        'SELECT * FROM terminals ORDER BY id',
      ];
      try {
        for (const query of queries) {
          expect(fixture.sqlite.prepare(query).all(), query).toEqual(upgraded.prepare(query).all());
        }
      } finally {
        upgraded.close();
      }
    });

    it('only reads the beta database and leaves no working copy behind', async () => {
      await importLegacy({ sources: ['v1-beta'] });

      const beta = new Database(join(directory, 'emdash3.db'), { readonly: true });
      try {
        expect(beta.prepare(`SELECT path FROM projects WHERE id = 'beta-local'`).get()).toEqual({
          path: '/home/robin/beta-local',
        });
        expect(
          beta.prepare(`SELECT name FROM sqlite_master WHERE name = 'workspaces'`).all()
        ).toEqual([]);
        expect(beta.prepare('SELECT count(*) FROM __drizzle_migrations').pluck().get()).toBe(7);
      } finally {
        beta.close();
      }
      expect(readdirSync(directory)).toEqual(['emdash3.db']);
    });

    it('is left out of an import of v0 alone', async () => {
      seedV0Database(directory);

      await importLegacy({ sources: ['v0'] });

      expect(status).toBe('completed');
      expect(projectFolders(fixture.sqlite)).toEqual([
        localFolder('v0-clone', '/home/robin/v0-clone'),
        localFolder('v0-only', '/home/robin/v0-only'),
        localFolder('v0-shared', SHARED_PATH),
      ]);
      expect(ids(fixture.sqlite, 'tasks')).toEqual([
        'v0-clone-task',
        'v0-only-task',
        'v0-shared-task',
      ]);
      expect(ids(fixture.sqlite, 'ssh_connections')).toEqual([]);
      expectSignInPreserved();
      expectSoundDatabase(fixture.sqlite);
    });
  });

  describe('together with v0', () => {
    beforeEach(() => {
      seedBetaDatabase(directory);
      seedV0Database(directory);
    });

    it('keeps beta projects in their folders and skips the v0 projects they conflict with', async () => {
      await importLegacy({ sources: ['v0', 'v1-beta'] });

      expect(status).toBe('completed');
      expect(projectFolders(fixture.sqlite)).toEqual([
        localFolder('beta-clone', '/home/robin/beta-clone'),
        localFolder('beta-local', '/home/robin/beta-local'),
        betaRemoteFolder,
        localFolder('beta-shared', SHARED_PATH),
        localFolder('v0-only', '/home/robin/v0-only'),
      ]);
      expect(taskFolders(fixture.sqlite, 'beta-')).toEqual(betaTaskFolders);
      expect(taskFolders(fixture.sqlite, 'v0-')).toEqual([
        { id: 'v0-only-task', kind: 'worktree', path: '/home/robin/worktrees/v0-only' },
      ]);
      expect(ids(fixture.sqlite, 'terminals')).toEqual([
        'beta-local-terminal',
        'beta-shared-terminal',
      ]);
      expect(ids(fixture.sqlite, 'ssh_connections')).toEqual(['beta-ssh']);
      expect(fixture.sqlite.prepare('SELECT count(*) FROM conversations').pluck().get()).toBe(4);
      expectSignInPreserved();
      expectSoundDatabase(fixture.sqlite);
    });

    it('replaces a conflicting beta project with the v0 one when v0 is chosen', async () => {
      const conflictChoices = Object.fromEntries(
        [localProjectIdentityKey(SHARED_PATH), ...gitRemoteIdentityKeys(WIDGETS_REMOTE)].map(
          (key) => [key, 'v0' as const]
        )
      );

      await importLegacy({ sources: ['v0', 'v1-beta'], conflictChoices });

      expect(status).toBe('completed');
      expect(projectFolders(fixture.sqlite)).toEqual([
        localFolder('beta-local', '/home/robin/beta-local'),
        betaRemoteFolder,
        localFolder('v0-clone', '/home/robin/v0-clone'),
        localFolder('v0-only', '/home/robin/v0-only'),
        localFolder('v0-shared', SHARED_PATH),
      ]);
      expect(ids(fixture.sqlite, 'tasks')).toEqual([
        'beta-local-direct',
        'beta-local-task',
        'beta-remote-task',
        'v0-clone-task',
        'v0-only-task',
        'v0-shared-task',
      ]);
      expect(ids(fixture.sqlite, 'terminals')).toEqual(['beta-local-terminal']);
      expect(
        fixture.sqlite.prepare('SELECT project_id FROM project_remotes').pluck().all()
      ).toEqual([]);
      // The replaced beta projects leave no folder behind, and the shared one has one owner.
      expect(
        fixture.sqlite
          .prepare(
            `SELECT path FROM workspaces
             WHERE path IN ('${SHARED_PATH}', '/home/robin/beta-clone') ORDER BY path`
          )
          .pluck()
          .all()
      ).toEqual([SHARED_PATH]);
      expectSignInPreserved();
      expectSoundDatabase(fixture.sqlite);
    });

    it('unlinks what other projects keep in the tasks of a replaced project', async () => {
      const beta = new Database(join(directory, 'emdash3.db'));
      beta.exec(`
        INSERT INTO conversations (id, project_id, task_id, title, provider)
          VALUES ('crossing-conversation', 'beta-local', 'beta-shared-task', 'Crossing', 'claude');
        INSERT INTO terminals (id, project_id, task_id, name)
          VALUES ('crossing-terminal', 'beta-local', 'beta-shared-task', 'Terminal');
      `);
      beta.close();

      await importLegacy({
        sources: ['v0', 'v1-beta'],
        conflictChoices: { [localProjectIdentityKey(SHARED_PATH)]: 'v0' },
      });

      expect(status).toBe('completed');
      expect(
        fixture.sqlite
          .prepare(
            `SELECT project_id AS projectId, task_id AS taskId FROM conversations
             WHERE id = 'crossing-conversation'`
          )
          .get()
      ).toEqual({ projectId: 'beta-local', taskId: null });
      expect(ids(fixture.sqlite, 'terminals')).toEqual(['beta-local-terminal']);
      expectSoundDatabase(fixture.sqlite);
    });
  });

  it('imports a beta database that stopped at the first migration', async () => {
    const beta = createBetaDatabase(join(directory, 'emdash3.db'), '0000_cuddly_scarecrow');
    beta.exec(`
      INSERT INTO projects (id, name, path) VALUES ('oldest', 'Oldest', '/home/robin/oldest');
      INSERT INTO tasks (id, project_id, name, status, source_branch)
        VALUES ('oldest-task', 'oldest', 'Oldest task', 'todo', 'main');
    `);
    beta.close();

    await importLegacy({ sources: ['v1-beta'] });

    expect(status).toBe('kept-beta');
    expect(projectFolders(fixture.sqlite)).toEqual([localFolder('oldest', '/home/robin/oldest')]);
    expect(
      fixture.sqlite.prepare('SELECT id, source_branch AS sourceBranch FROM tasks').all()
    ).toEqual([{ id: 'oldest-task', sourceBranch: '{"type":"local","branch":"main"}' }]);
    expectSoundDatabase(fixture.sqlite);
  });

  it('keeps the destination when the beta database cannot be read', async () => {
    writeFileSync(join(directory, 'emdash3.db'), 'not a sqlite database, only its name');

    await expect(importLegacy({ sources: ['v1-beta'] })).rejects.toThrow();

    expect(status).toBeNull();
    expect(projectFolders(fixture.sqlite)).toEqual([
      localFolder('destination-project', '/home/robin/destination'),
    ]);
    expect(fixture.sqlite.prepare('SELECT count(*) FROM app_secrets').pluck().get()).toBe(3);
    expect(readdirSync(directory)).toEqual(['emdash3.db']);
    expectSoundDatabase(fixture.sqlite);
  });
});

describe('previewing the v1 beta database', () => {
  let fixture: FixtureDb;
  let directory: string;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    directory = mkdtempSync(join(tmpdir(), 'emdash-beta-preview-'));
    electron.userData = directory;
    setAppDb({ db: drizzle(fixture.sqlite, { schema }), sqlite: fixture.sqlite, close: () => {} });
  });

  afterEach(() => {
    resetAppDbForTests();
    fixture.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('counts beta projects and reports the v0 projects they conflict with', async () => {
    seedBetaDatabase(directory);
    seedV0Database(directory);

    const preview = await legacyPortOperations.getPreview();

    expect(preview.sources).toEqual({
      v0: { available: true, projects: 3, tasks: 3 },
      v1Beta: { available: true, projects: 4, tasks: 5 },
    });
    expect(
      preview.conflicts.map(({ identityKey, v0, v1Beta }) => [identityKey, v0.id, v1Beta.id])
    ).toEqual([
      [localProjectIdentityKey(SHARED_PATH), 'v0-shared', 'beta-shared'],
      [gitRemoteIdentityKeys(WIDGETS_REMOTE)[0], 'v0-clone', 'beta-clone'],
    ]);
    expect(readdirSync(directory).sort()).toEqual(['emdash.db', 'emdash3.db']);
  });
});

describe('deleteProjectsById', () => {
  let fixture: FixtureDb;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });

  afterEach(() => fixture.close());

  it("removes the project's workspaces and keeps the ones other projects use", () => {
    fixture.sqlite.exec(`
      INSERT INTO workspaces (id, type, kind, location, parent_id, path) VALUES
        ('replaced-repository', 'local', 'repository', 'local', NULL, '/work/replaced'),
        ('replaced-worktree', 'local', 'worktree', 'local', 'replaced-repository', '/work/wt-1'),
        ('replaced-unbound', 'local', 'worktree', 'local', 'replaced-repository', '/work/wt-2'),
        ('kept-repository', 'local', 'repository', 'local', NULL, '/work/kept'),
        ('kept-worktree', 'local', 'worktree', 'local', 'kept-repository', '/work/wt-3'),
        ('shared-repository', 'local', 'repository', 'local', NULL, '/work/shared'),
        ('shared-worktree', 'local', 'worktree', 'local', 'shared-repository', '/work/wt-4');
      INSERT INTO projects (id, name, repository_workspace_id, deleted_at) VALUES
        ('replaced', 'Replaced', 'replaced-repository', NULL),
        ('kept', 'Kept', 'kept-repository', NULL),
        ('replaced-shared', 'Replaced shared', 'shared-repository', NULL),
        ('removed-earlier', 'Removed earlier', 'shared-repository', '2026-01-01');
      INSERT INTO tasks (id, project_id, name, status, workspace_id) VALUES
        ('replaced-task', 'replaced', 'Replaced task', 'todo', 'replaced-worktree'),
        ('replaced-direct', 'replaced', 'Replaced direct', 'todo', 'replaced-repository'),
        ('kept-task', 'kept', 'Kept task', 'todo', 'kept-worktree'),
        ('kept-direct', 'kept', 'Kept direct', 'todo', 'kept-repository'),
        ('shared-task', 'removed-earlier', 'Shared task', 'todo', 'shared-worktree');
    `);

    deleteProjectsById(fixture.sqlite, new Set(['replaced', 'replaced-shared']));

    expect(ids(fixture.sqlite, 'projects')).toEqual(['kept', 'removed-earlier']);
    expect(ids(fixture.sqlite, 'tasks')).toEqual(['kept-direct', 'kept-task', 'shared-task']);
    expect(ids(fixture.sqlite, 'workspaces')).toEqual([
      'kept-repository',
      'kept-worktree',
      'shared-repository',
      'shared-worktree',
    ]);
    expectSoundDatabase(fixture.sqlite);
  });
});
