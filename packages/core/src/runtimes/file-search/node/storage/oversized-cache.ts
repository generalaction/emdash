import { closeSync, existsSync, openSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import type { Logger } from '@emdash/shared/logger';

/**
 * Before #3451 the cache was created without auto-vacuum and could bloat to tens of GB, which it
 * keeps for good. Delete such a file once it and its WAL exceed 1 GiB; a file this code created
 * (incremental auto-vacuum) is never deleted, so this cannot loop.
 */
export function discardBloatedFileSearchCache(
  databasePath: string,
  logger: Logger,
  aboveBytes = 1024 ** 3
): void {
  const discarded = `${databasePath}.discarded`;
  try {
    removeQuietly(discarded);
    if (databasePath === ':memory:' || !existsSync(databasePath)) return;
    const wal = `${databasePath}-wal`;
    const bytes = statSync(databasePath).size + (existsSync(wal) ? statSync(wal).size : 0);
    if (bytes <= aboveBytes || !createdWithoutAutoVacuum(databasePath)) return;
    // Renaming first keeps the database and its WAL together if either cannot be removed.
    renameSync(databasePath, discarded);
    try {
      rmSync(wal, { force: true });
    } catch (error) {
      renameSync(discarded, databasePath);
      throw error;
    }
    removeQuietly(`${databasePath}-shm`);
    removeQuietly(discarded);
    logger.warn('Deleted a bloated file-search cache; it is rebuilt as roots are opened', {
      databasePath,
      bytes,
    });
  } catch (error) {
    logger.warn('Could not delete a bloated file-search cache; keeping it', {
      databasePath,
      error,
    });
  }
}

/** SQLite stores the largest root b-tree page at header offset 52; it is 0 without auto-vacuum. */
function createdWithoutAutoVacuum(databasePath: string): boolean {
  const header = Buffer.alloc(56);
  const fd = openSync(databasePath, 'r');
  try {
    readSync(fd, header, 0, header.length, 0);
  } finally {
    closeSync(fd);
  }
  return header.toString('latin1', 0, 16) === 'SQLite format 3\0' && header.readUInt32BE(52) === 0;
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Retried on the next start.
  }
}
