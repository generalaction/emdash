import { openFixture, type FixtureDb } from '@tooling/utils/db';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteProjectsById } from './destination-cleanup';
import { listUserTables } from './reset';
import { importAtomically, quoteIdentifier } from './sqlite-utils';

/** Deletes the projects the way the import does: one transaction, foreign keys disabled. */
function deleteDuringImport(sqlite: Database.Database, projectIds: string[]): void {
  importAtomically(sqlite, () => deleteProjectsById(sqlite, new Set(projectIds)));
}

function rows(sqlite: Database.Database, sql: string): unknown[] {
  return sqlite.prepare(sql).raw().all();
}

describe('deleteProjectsById with foreign keys disabled', () => {
  let fixture: FixtureDb;
  let sqlite: Database.Database;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    sqlite = fixture.sqlite;
    sqlite.exec(`
      INSERT INTO projects (id, name) VALUES ('replaced', 'Replaced'), ('kept', 'Kept');
      INSERT INTO tasks (id, project_id, name, status) VALUES
        ('replaced-task', 'replaced', 'Replaced task', 'todo'),
        ('kept-task', 'kept', 'Kept task', 'todo');
    `);
  });

  afterEach(() => fixture.close());

  // A new foreign key to one of these tables needs its ON DELETE action in deleteProjectsById.
  it('covers every foreign key that a deleted project reaches', () => {
    const reached = new Set(['projects', 'tasks', 'conversations', 'terminals', 'workspaces']);
    const foreignKeys = listUserTables(sqlite).flatMap((table) =>
      (
        sqlite.pragma(`foreign_key_list(${quoteIdentifier(table)})`) as Array<{
          table: string;
          from: string;
          on_delete: string;
        }>
      )
        .filter((key) => reached.has(key.table))
        .map((key) => `${table}.${key.from} -> ${key.table} ${key.on_delete}`)
    );

    expect(foreignKeys.sort()).toEqual([
      'automations.project_id -> projects SET NULL',
      'conversations.project_id -> projects CASCADE',
      'conversations.task_id -> tasks SET NULL',
      'project_remotes.project_id -> projects CASCADE',
      'project_settings.project_id -> projects CASCADE',
      'tasks.project_id -> projects CASCADE',
      'terminals.project_id -> projects CASCADE',
      'terminals.task_id -> tasks CASCADE',
    ]);
  });

  it('deletes the settings of a deleted project', () => {
    sqlite.exec(`
      INSERT INTO project_settings (project_id, base_project_settings_json) VALUES
        ('replaced', '{"tmux":true}'), ('kept', '{"tmux":false}');
    `);

    deleteDuringImport(sqlite, ['replaced']);

    expect(
      rows(sqlite, 'SELECT project_id, base_project_settings_json FROM project_settings')
    ).toEqual([['kept', '{"tmux":false}']]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps the automations of a deleted project without a project', () => {
    sqlite.exec(`
      INSERT INTO automations (id, name, project_id, created_at, updated_at) VALUES
        ('of-replaced', 'Of replaced', 'replaced', 1, 1),
        ('of-kept', 'Of kept', 'kept', 1, 1),
        ('of-none', 'Of none', NULL, 1, 1);
    `);

    deleteDuringImport(sqlite, ['replaced']);

    expect(rows(sqlite, 'SELECT id, project_id FROM automations ORDER BY id')).toEqual([
      ['of-kept', 'kept'],
      ['of-none', null],
      ['of-replaced', null],
    ]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('unlinks conversations outside the project from its tasks', () => {
    sqlite.exec(`
      INSERT INTO conversations (id, project_id, task_id, title) VALUES
        ('adopted', NULL, 'replaced-task', 'Adopted'),
        ('crossing', 'kept', 'replaced-task', 'Crossing'),
        ('of-kept', 'kept', 'kept-task', 'Of kept'),
        ('of-replaced', 'replaced', 'replaced-task', 'Of replaced'),
        ('of-replaced-elsewhere', 'replaced', 'kept-task', 'Of replaced elsewhere');
    `);

    deleteDuringImport(sqlite, ['replaced']);

    expect(rows(sqlite, 'SELECT id, project_id, task_id FROM conversations ORDER BY id')).toEqual([
      ['adopted', null, null],
      ['crossing', 'kept', null],
      ['of-kept', 'kept', 'kept-task'],
    ]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('deletes terminals that belong to the project or to one of its tasks', () => {
    sqlite.exec(`
      INSERT INTO terminals (id, project_id, task_id, name) VALUES
        ('crossing', 'kept', 'replaced-task', 'Crossing'),
        ('of-kept', 'kept', 'kept-task', 'Of kept'),
        ('of-replaced', 'replaced', 'replaced-task', 'Of replaced'),
        ('of-replaced-elsewhere', 'replaced', 'kept-task', 'Of replaced elsewhere');
    `);

    deleteDuringImport(sqlite, ['replaced']);

    expect(rows(sqlite, 'SELECT id FROM terminals')).toEqual([['of-kept']]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('cleans up the tables that only older schemas have', () => {
    sqlite.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE
      );
      CREATE TABLE editor_buffers (
        id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE
      );
      INSERT INTO conversations (id, project_id, task_id, title) VALUES
        ('crossing', 'kept', 'replaced-task', 'Crossing'),
        ('of-replaced', 'replaced', 'replaced-task', 'Of replaced');
      INSERT INTO messages VALUES ('crossing-message', 'crossing'), ('message', 'of-replaced');
      INSERT INTO editor_buffers VALUES ('kept-buffer', 'kept'), ('buffer', 'replaced');
    `);

    deleteDuringImport(sqlite, ['replaced']);

    expect(rows(sqlite, 'SELECT id FROM messages')).toEqual([['crossing-message']]);
    expect(rows(sqlite, 'SELECT id FROM editor_buffers')).toEqual([['kept-buffer']]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });

  it('works on a database that has only projects', () => {
    sqlite.pragma('foreign_keys = OFF');
    for (const table of listUserTables(sqlite)) {
      if (table !== 'projects') sqlite.exec(`DROP TABLE ${quoteIdentifier(table)}`);
    }

    deleteDuringImport(sqlite, ['replaced']);

    expect(rows(sqlite, 'SELECT id FROM projects')).toEqual([['kept']]);
  });

  it('deletes thousands of projects at once', () => {
    const replaced = Array.from({ length: 5000 }, (_, index) => `bulk-${index}`);
    sqlite.transaction(() => {
      for (const id of replaced) {
        sqlite.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(id, id);
        sqlite.prepare('INSERT INTO project_settings (project_id) VALUES (?)').run(id);
        sqlite
          .prepare(`INSERT INTO tasks (id, project_id, name, status) VALUES (?, ?, 'Task', 'todo')`)
          .run(`${id}-task`, id);
        sqlite
          .prepare(`INSERT INTO conversations (id, task_id, title) VALUES (?, ?, 'Adopted')`)
          .run(`${id}-conversation`, `${id}-task`);
      }
    })();

    deleteDuringImport(sqlite, replaced);

    expect(rows(sqlite, 'SELECT id FROM projects')).toEqual([['kept'], ['replaced']]);
    expect(rows(sqlite, 'SELECT count(*), count(task_id) FROM conversations')).toEqual([[5000, 0]]);
    expect(rows(sqlite, 'SELECT count(*) FROM project_settings')).toEqual([[0]]);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  });
});
