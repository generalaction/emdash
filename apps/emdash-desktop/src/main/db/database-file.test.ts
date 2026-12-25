import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDefaultDatabasePath } from './database-file';
import { CURRENT_DB_FILENAME } from './default-path';

describe('resolveDefaultDatabasePath', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  // f598bdf7b2: a first launch with no userData directory yet (fresh canary
  // install) returned a path whose directory did not exist, so opening the
  // database failed at startup.
  it('creates a missing userData directory so the database can be opened', () => {
    const root = mkdtempSync(join(tmpdir(), 'emdash-db-path-'));
    roots.push(root);
    const userData = join(root, 'Application Support', 'emdash-canary');

    const databasePath = resolveDefaultDatabasePath(userData);

    expect(databasePath).toBe(join(userData, CURRENT_DB_FILENAME));
    expect(existsSync(dirname(databasePath))).toBe(true);
  });

  it('rebuilds from a previous database and ignores a leftover partial copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'emdash-db-copy-'));
    roots.push(root);
    const userData = join(root, 'profile');
    const previousPath = join(userData, 'emdash3.db');
    const temporaryPath = join(userData, 'emdash4.db.tmp');
    mkdirSync(userData, { recursive: true });

    const previous = new Database(previousPath);
    previous.exec('CREATE TABLE imported (value TEXT); CREATE TABLE app_secrets (key TEXT);');
    previous.prepare('INSERT INTO imported (value) VALUES (?)').run('kept');
    previous.prepare('INSERT INTO app_secrets (key) VALUES (?)').run('removed');
    previous.close();
    writeFileSync(temporaryPath, 'partial sqlite copy');

    const currentPath = resolveDefaultDatabasePath(userData);

    expect(currentPath).toBe(join(userData, CURRENT_DB_FILENAME));
    expect(existsSync(temporaryPath)).toBe(false);
    const current = new Database(currentPath, { readonly: true });
    expect(current.prepare('SELECT value FROM imported').get()).toEqual({ value: 'kept' });
    expect(current.prepare('SELECT COUNT(*) AS count FROM app_secrets').get()).toEqual({
      count: 0,
    });
    current.close();
  });

  it('leaves no current database when copying the previous database fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'emdash-db-copy-failure-'));
    roots.push(root);
    const userData = join(root, 'profile');
    const previousPath = join(userData, 'emdash3.db');
    const currentPath = join(userData, CURRENT_DB_FILENAME);
    const temporaryPath = `${currentPath}.tmp`;
    mkdirSync(userData, { recursive: true });
    writeFileSync(previousPath, 'not sqlite');

    expect(() => resolveDefaultDatabasePath(userData)).toThrow();
    expect(existsSync(currentPath)).toBe(false);
    expect(existsSync(temporaryPath)).toBe(false);
  });
});
