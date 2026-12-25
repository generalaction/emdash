import {
  defineDerivedSqliteStore,
  betterSqlite3Driver,
} from '@emdash/core/primitives/sqlite-store/node';
import { schemaFingerprint, schemaSqlStatements } from './schema-sql.generated';

/**
 * Raise to rebuild caches that hold wrong data under an unchanged schema.
 * 1: GitHub PRs from deleted forks were cached with the base repository as their head.
 */
const dataRevision = 1;

export const pullRequestSqliteStore = defineDerivedSqliteStore({
  name: 'pull-requests',
  driver: betterSqlite3Driver,
  version: schemaFingerprint + dataRevision,
  createSchema(connection) {
    for (const statement of schemaSqlStatements) connection.exec(statement);
  },
});
