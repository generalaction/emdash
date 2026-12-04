/**
 * Property: every shipped database reaches the same schema as a fresh install, with
 * foreign keys enforced and none dangling, and a second start changes nothing.
 *
 * The domain is finite — one committed fixture per historical schema (`tooling/fixtures`),
 * plus the empty database — so every element is checked (exhaustive, not sampled). Each
 * fixture is loaded into memory (`new Database(buffer)`), so the whole set runs in about a
 * second.
 *
 * Laws, for every fixture f:
 *  - `initializeDatabase(f)` does not throw;
 *  - afterwards `sqlite_master` equals the fresh install's (tables, indexes, triggers and
 *    their SQL), i.e. every upgrade path ends in the same schema;
 *  - `PRAGMA foreign_keys` is 1 and `PRAGMA foreign_key_check` is empty;
 *  - every table that exists before and after keeps at least as many rows (table rebuilds
 *    must not cascade-delete children); `kv` is exempt, migrations prune obsolete markers;
 *  - a second `initializeDatabase` changes neither the schema nor the bookkeeping;
 * and when a migration throws, `PRAGMA foreign_keys` is still 1 afterwards.
 *
 * Guards:
 *  - pr502 (8231d54d38) foreign-key enforcement stayed off after a migration failed;
 *  - pr502 (e0f416e06e), foreign-keys-off half: migrations ran with foreign keys enforced,
 *    so a table rebuild's DROP TABLE cascaded into child tables (tasks, conversations, ...
 *    emptied). Its apply-by-hash and workspace-to-task recovery halves have no counterpart
 *    today and are not tested;
 *  - 2820d27664 migration 0006 shipped as a comment only, so the tasks table rebuild that
 *    later migrations rely on never ran on upgrade.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { initializeDatabase } from '@main/db/initialize';

const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

const fixturesDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../tooling/fixtures'
);
const fixtures = fs
  .readdirSync(fixturesDir)
  .filter((name) => name.endsWith('.db'))
  .sort();

function schema(db: Database.Database): string {
  return JSON.stringify(
    db
      .prepare(
        `SELECT type, name, tbl_name, sql FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`
      )
      .all()
  );
}

function rowCounts(db: Database.Database): Map<string, number> {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table'
       AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_index%' AND name <> 'kv'`
    )
    .all() as Array<{ name: string }>;
  return new Map(
    tables.map(({ name }) => [
      name,
      (db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n,
    ])
  );
}

function bookkeeping(db: Database.Database): string {
  return JSON.stringify(db.prepare('SELECT hash, created_at FROM __drizzle_migrations').all());
}

async function fresh(): Promise<string> {
  const db = new Database(':memory:');
  try {
    await initializeDatabase(db);
    return schema(db);
  } finally {
    db.close();
  }
}

describe('database upgrade paths (exhaustive over shipped schemas)', () => {
  it(
    'every fixture upgrades to the fresh schema with foreign keys on and intact',
    async () => {
      const target = await fresh();
      const failures: string[] = [];
      for (const name of fixtures) {
        const bytes = fs.readFileSync(path.join(fixturesDir, name));
        // WAL-mode files cannot be opened from memory: mark them as rollback-journal files.
        bytes[18] = 1;
        bytes[19] = 1;
        const db = new Database(bytes);
        try {
          const rowsBefore = rowCounts(db);
          await initializeDatabase(db);
          for (const [table, n] of rowCounts(db)) {
            const was = rowsBefore.get(table);
            if (was !== undefined && n < was) failures.push(`${name}: ${table} ${was} → ${n} rows`);
          }
          if (schema(db) !== target) failures.push(`${name}: schema differs from a fresh install`);
          if (db.pragma('foreign_keys', { simple: true }) !== 1) {
            failures.push(`${name}: foreign keys off`);
          }
          const dangling = db.prepare('PRAGMA foreign_key_check').all();
          if (dangling.length) failures.push(`${name}: ${dangling.length} dangling references`);
          const before = [schema(db), bookkeeping(db)];
          await initializeDatabase(db);
          if (schema(db) !== before[0] || bookkeeping(db) !== before[1]) {
            failures.push(`${name}: second start changed the database`);
          }
        } catch (error) {
          failures.push(`${name}: ${String(error)}`);
        } finally {
          db.close();
        }
      }
      expect(failures).toEqual([]);
    },
    TIMEOUT_MS
  );

  it('a failing migration still leaves foreign keys enforced', async () => {
    const db = new Database(':memory:');
    try {
      // The first migration creates `app_settings`; an existing table makes it throw.
      db.exec('CREATE TABLE app_settings (x)');
      await expect(initializeDatabase(db)).rejects.toThrow(/already exists/);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    } finally {
      db.close();
    }
  });
});
