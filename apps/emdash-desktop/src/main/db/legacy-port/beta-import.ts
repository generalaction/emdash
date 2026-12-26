import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { copySqliteDatabase } from '@main/db/database-file';
import { initializeDatabase } from '@main/db/initialize';
import { log } from '@main/lib/logger';
import { clearDestinationDataPreservingSignIn } from './reset';
import {
  columnsForTable,
  quoteIdentifier,
  quoteSqliteString,
  tableExists,
  withForeignKeysDisabled,
} from './sqlite-utils';

const COPY_TABLE_ORDER = [
  'app_settings',
  'pull_request_users',
  'pull_requests',
  'pull_request_labels',
  'pull_request_assignees',
  'pull_request_checks',
  'ssh_connections',
  'workspaces',
  'projects',
  'project_remotes',
  'tasks',
  'conversations',
  'terminals',
  'messages',
  'editor_buffers',
] as const;

function copyTable(sqlite: Database.Database, tableName: string): void {
  if (!tableExists(sqlite, tableName) || !tableExists(sqlite, tableName, 'beta')) return;

  const destinationColumns = new Set(columnsForTable(sqlite, 'main', tableName));
  const sourceColumns = columnsForTable(sqlite, 'beta', tableName);
  const columns = sourceColumns.filter((column) => destinationColumns.has(column));
  if (columns.length === 0) return;

  const columnSql = columns.map(quoteIdentifier).join(', ');
  const quotedTable = quoteIdentifier(tableName);
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO ${quotedTable} (${columnSql}) SELECT ${columnSql} FROM beta.${quotedTable}`
    )
    .run();
}

function copyAttachedBetaTables(sqlite: Database.Database): void {
  clearDestinationDataPreservingSignIn(sqlite);
  for (const tableName of COPY_TABLE_ORDER) {
    copyTable(sqlite, tableName);
  }
}

export function copyAttachedBetaDatabaseIntoDestination(sqlite: Database.Database): void {
  copyAttachedBetaTables(sqlite);
}

/**
 * Runs `action` with a throwaway copy of the beta database brought to the current schema.
 *
 * emdash3.db stopped receiving migrations when the app moved to emdash4.db, so its projects
 * still carry their own `path` and it has no `workspaces` table. Copying it by shared column
 * names loses every project's folder. The copy is upgraded by the same migrations a first
 * launch applies to that file, so its rows can be copied as they are. The beta database
 * itself is only read.
 */
export async function withMigratedBetaDatabase<T>(
  betaDatabasePath: string,
  workingDirectory: string,
  action: (migratedBetaDatabasePath: string) => T
): Promise<T> {
  // A directory of its own, so overlapping callers never share a copy or its WAL files.
  const copyDirectory = mkdtempSync(join(workingDirectory, 'emdash3-import-'));

  try {
    const migratedPath = join(copyDirectory, 'emdash3.db');
    copySqliteDatabase(betaDatabasePath, migratedPath);
    const migrated = new Database(migratedPath, { fileMustExist: true });
    try {
      await initializeDatabase(migrated);
    } finally {
      migrated.close();
    }
    return action(migratedPath);
  } finally {
    try {
      rmSync(copyDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      // The import has already committed or rolled back: a leftover copy must not fail it.
      log.warn('legacy-port: failed to remove the migrated beta copy', {
        copyDirectory,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function withBetaDatabaseAttached<T>(
  sqlite: Database.Database,
  betaDatabasePath: string,
  action: () => T
): T {
  sqlite.exec(`ATTACH DATABASE ${quoteSqliteString(betaDatabasePath)} AS beta`);

  try {
    return action();
  } finally {
    sqlite.exec('DETACH DATABASE beta');
  }
}

export function importBetaDatabaseIntoDestination(
  sqlite: Database.Database,
  betaDatabasePath: string
): void {
  withForeignKeysDisabled(sqlite, () => {
    sqlite.exec(`ATTACH DATABASE ${quoteSqliteString(betaDatabasePath)} AS beta`);

    try {
      sqlite.transaction(() => {
        copyAttachedBetaTables(sqlite);
      })();
    } finally {
      sqlite.exec('DETACH DATABASE beta');
    }
  });
}
