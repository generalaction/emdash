/**
 * Property: the bundled migration runner never re-applies a migration that already ran,
 * whatever bookkeeping a previous runner left behind, and it always leaves foreign-key
 * enforcement on.
 *
 * Every run starts from a database migrated up to an arbitrary number k ≥ 1 of the shipped
 * migrations (the journal the runner sees is cut to its first k entries), rewrites the
 * bookkeeping of an arbitrary subset of its `__drizzle_migrations` rows the way other writers
 * do: a different hash (drizzle-kit's migrator hashes differently; a migration file
 * re-formatted after shipping) or a duplicated row. Then it runs `initializeDatabase` with the
 * journal cut to its first t entries, k ≤ t ≤ min(k + 8, all shipped): half the runs have
 * nothing pending (t = k), the others up to 8 pending migrations. The database at every k is
 * built once per file, one migration at a time, and copied per run.
 *
 * Laws:
 *  - the runner does not throw (re-applying any shipped migration throws: tables exist);
 *  - the schema (`sqlite_master`) ends equal to the database migrated up to t, and exactly
 *    one bookkeeping row is added per migration after the first k;
 *  - `PRAGMA foreign_keys` is 1 afterwards.
 *
 * Guards:
 *  - 9705c50eea migrations were skipped by content hash, so a database whose recorded
 *    hashes differed re-ran already-applied migrations and failed to start.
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

// The database migrated up to each k (index k - 1), serialized, and its schema; built by
// revealing one more journal entry per run of the runner, then checked against one full run.
const snapshots: { bytes: Buffer; schema: string }[] = [];
let shipped = 0;

beforeAll(async () => {
  const db = new Database(':memory:');
  await initializeDatabase(db);
  shipped = count(db);
  const fullSchema = schema(db);
  db.close();

  const stepwise = new Database(':memory:');
  try {
    for (let k = 1; k <= shipped; k++) {
      visible.count = k;
      await initializeDatabase(stepwise);
      if (count(stepwise) !== k) throw new Error(`${count(stepwise)} rows after ${k} migrations`);
      snapshots.push({ bytes: stepwise.serialize(), schema: schema(stepwise) });
    }
  } finally {
    visible.count = Number.POSITIVE_INFINITY;
  }
  stepwise.close();
  if (snapshots[shipped - 1].schema !== fullSchema) {
    throw new Error('migrating one at a time differs from migrating in one go');
  }
});

function count(db: Database.Database): number {
  return (db.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get() as { n: number }).n;
}

function schema(db: Database.Database): string {
  return JSON.stringify(
    db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all()
  );
}

// Slow at FC_NUM_RUNS=2000, so the timeout follows the run count (agents/workflows/testing.md).
const TIMEOUT_MS = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('bundled migration runner (property)', () => {
  it(
    'never re-applies an applied migration and leaves FK enforcement on',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.nat(),
          fc.nat({ max: 15 }),
          fc.uniqueArray(fc.nat({ max: 200 }), { maxLength: 8 }),
          fc.constantFrom('rehash', 'duplicate'),
          async (k0, p0, picks, how) => {
            const k = (k0 % shipped) + 1;
            // Half the runs have nothing pending, the others 1 to 8 migrations (fewer near the end).
            const t = Math.min(shipped, k + (p0 < 8 ? 0 : p0 - 7));
            const db = new Database(snapshots[k - 1].bytes);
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
              visible.count = t;
              try {
                await initializeDatabase(db);
              } finally {
                visible.count = Number.POSITIVE_INFINITY;
              }
              const added = count(db) - countBefore;
              if (schema(db) !== snapshots[t - 1].schema) {
                throw new Error(`schema differs from migrated up to ${t} (k=${k}, ${how} ${ids})`);
              }
              if (added !== t - k) {
                throw new Error(`${added} bookkeeping rows added, ${t - k} pending (k=${k})`);
              }
              if (db.pragma('foreign_keys', { simple: true }) !== 1) {
                throw new Error('foreign keys left off');
              }
            } finally {
              db.close();
            }
          }
        ),
        { interruptAfterTimeLimit: Math.floor(TIMEOUT_MS * 0.8), markInterruptAsFailure: true }
      );
    },
    TIMEOUT_MS
  );
});
