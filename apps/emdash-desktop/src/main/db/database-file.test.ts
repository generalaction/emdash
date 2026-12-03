import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
});
