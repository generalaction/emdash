/**
 * Property: the bundled migration runner never re-applies a migration that already ran,
 * whatever bookkeeping a previous runner left behind, and it always leaves foreign-key
 * enforcement on.
 *
 * Every run migrates a database up to an arbitrary number k ≥ 1 of the shipped migrations
 * (the journal the runner sees is cut to its first k entries), rewrites the bookkeeping of an
 * arbitrary subset of its `__drizzle_migrations` rows the way other writers do: a different
 * hash (drizzle-kit's migrator hashes differently; a migration file re-formatted after
 * shipping) or a duplicated row. Then it runs `initializeDatabase` with the full journal.
 *
 * Laws:
 *  - the runner does not throw (re-applying any shipped migration throws: tables exist);
 *  - the schema (`sqlite_master`) ends equal to a database migrated in one go, and exactly
 *    one bookkeeping row is added per migration after the first k (none when k is all);
 *  - `PRAGMA foreign_keys` is 1 afterwards.
 *
 * Guards:
 *  - 9705c50eea migrations were skipped by content hash, so a database whose recorded
 *    hashes differed re-ran already-applied migrations and failed to start.
 * (The FK law is checked too, but runs here have nothing pending, so it does not guard
 * pr502: removing the runner's `finally { foreign_keys = ON }` passes this property.)
 */
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { beforeAll, describe, it, vi } from 'vitest';
import { initializeDatabase } from '@main/db/initialize';

// How many journal entries the runner sees; the rest are "not shipped yet".
const visible = vi.hoisted(() => ({ count: Number.POSITIVE_INFINITY }));
vi.mock('@root/drizzle/meta/_journal.json', async (importOriginal) => {
  const real = (await importOriginal<{ default: { entries: unknown[] } }>()).default;
  return {
    default: {
      ...real,
      get entries() {
        return real.entries.slice(0, visible.count);
      },
    },
  };
});

// A fully migrated database, made once.
let fullSchema = '';
let shipped = 0;

beforeAll(async () => {
  const db = new Database(':memory:');
  await initializeDatabase(db);
  shipped = count(db);
  fullSchema = schema(db);
  db.close();
});

function count(db: Database.Database): number {
  return (db.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number }).n;
}

async function migratedUpTo(k: number): Promise<Database.Database> {
  const db = new Database(':memory:');
  visible.count = k;
  try {
    await initializeDatabase(db);
  } finally {
    visible.count = Number.POSITIVE_INFINITY;
  }
  return db;
}

function schema(db: Database.Database): string {
  return JSON.stringify(
    db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all()
  );
}

describe('bundled migration runner (property)', () => {
  it('never re-applies an applied migration and leaves FK enforcement on', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat(),
        fc.uniqueArray(fc.nat({ max: 200 }), { maxLength: 8 }),
        fc.constantFrom('rehash', 'duplicate'),
        async (k0, picks, how) => {
          // Half the runs start fully migrated: nothing is pending.
          const k = k0 % 2 === 0 ? shipped : (k0 % shipped) + 1;
          const db = await migratedUpTo(k);
          try {
            const ids = [...new Set(picks.map((p) => (p % k) + 1))];
            for (const id of ids) {
              if (how === 'rehash') {
                db.prepare(
                  `UPDATE __drizzle_migrations SET hash = 'other-' || id WHERE id = ?`
                ).run(id);
              } else {
                db.prepare(
                  `INSERT INTO __drizzle_migrations (hash, created_at)
                   SELECT 'dup-' || hash, created_at FROM __drizzle_migrations WHERE id = ?`
                ).run(id);
              }
            }
            const countBefore = count(db);
            await initializeDatabase(db);
            const added = count(db) - countBefore;
            if (schema(db) !== fullSchema) {
              throw new Error(`schema differs from a full migration (k=${k}, ${how} ${ids})`);
            }
            if (added !== shipped - k) {
              throw new Error(`${added} bookkeeping rows added, ${shipped - k} pending (k=${k})`);
            }
            if (db.pragma('foreign_keys', { simple: true }) !== 1) {
              throw new Error('foreign keys left off');
            }
          } finally {
            db.close();
          }
        }
      )
    );
  });
});
