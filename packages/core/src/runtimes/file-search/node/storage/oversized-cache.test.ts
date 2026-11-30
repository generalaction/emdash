import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStubLogger } from '@emdash/shared/testing';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { discardBloatedFileSearchCache } from './oversized-cache';
import { fileSearchStore } from './store';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    chmodSync(directory, 0o755);
    rmSync(directory, { recursive: true, force: true });
  }
});

const ABOVE = 64 * 1024;

describe('discardBloatedFileSearchCache', () => {
  it('deletes an old bloated cache and only its own files, then opens a fresh one', () => {
    const directory = createDirectory();
    const databasePath = path.join(directory, 'emdash4-file-search.db');
    createLegacyCache(databasePath, 2 * 1024 * 1024);
    writeFileSync(`${databasePath}-wal`, '');
    writeFileSync(`${databasePath}-shm`, '');
    const bystanders = ['emdash4.db', 'emdash4.db-wal', 'emdash4-file-search.db.backup-1', 'x.dbx'];
    for (const name of bystanders) writeFileSync(path.join(directory, name), 'keep');
    const { logger, calls } = createStubLogger();

    discardBloatedFileSearchCache(databasePath, logger, ABOVE);

    expect(readdirSync(directory).sort()).toEqual([...bystanders].sort());
    expect(calls).toEqual([
      expect.objectContaining({ level: 'warn', message: expect.stringContaining('Deleted') }),
    ]);
    const handle = fileSearchStore.open(databasePath);
    expect(handle.connection.native.pragma('auto_vacuum', { simple: true })).toBe(2);
    handle.close();
  });

  it('never deletes a cache this code created, however large', () => {
    const directory = createDirectory();
    const databasePath = path.join(directory, 'file-search.db');
    const handle = fileSearchStore.open(databasePath);
    handle.connection.native.exec('CREATE TABLE padding(blob BLOB)');
    handle.connection.native.prepare('INSERT INTO padding VALUES (?)').run(Buffer.alloc(ABOVE * 4));
    handle.close();
    const { logger, calls } = createStubLogger();

    discardBloatedFileSearchCache(databasePath, logger, ABOVE);

    expect(existsSync(databasePath)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('leaves a small old cache, a missing file and memory alone', () => {
    const directory = createDirectory();
    const databasePath = path.join(directory, 'file-search.db');
    createLegacyCache(databasePath, 16 * 1024);
    const { logger, calls } = createStubLogger();

    discardBloatedFileSearchCache(databasePath, logger, 1024 * 1024);
    discardBloatedFileSearchCache(path.join(directory, 'missing.db'), logger, ABOVE);
    discardBloatedFileSearchCache(':memory:', logger, ABOVE);

    expect(existsSync(databasePath)).toBe(true);
    expect(calls).toEqual([]);
  });

  it('keeps the database and its WAL together when the WAL cannot be removed', () => {
    const directory = createDirectory();
    const databasePath = path.join(directory, 'file-search.db');
    createLegacyCache(databasePath, 2 * 1024 * 1024);
    // A directory in place of the WAL makes its removal fail, as a locked file would.
    mkdirSync(`${databasePath}-wal`);
    writeFileSync(path.join(`${databasePath}-wal`, 'held'), '');
    const { logger, calls } = createStubLogger();

    discardBloatedFileSearchCache(databasePath, logger, ABOVE);

    expect(readdirSync(directory).sort()).toEqual(['file-search.db', 'file-search.db-wal']);
    expect(calls).toEqual([
      expect.objectContaining({ level: 'warn', message: expect.stringContaining('keeping it') }),
    ]);
  });

  it('keeps the database when it cannot be moved', () => {
    const directory = createDirectory();
    const databasePath = path.join(directory, 'file-search.db');
    createLegacyCache(databasePath, 2 * 1024 * 1024);
    chmodSync(directory, 0o555);
    const { logger, calls } = createStubLogger();

    discardBloatedFileSearchCache(databasePath, logger, ABOVE);

    expect(existsSync(databasePath)).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

function createDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'emdash-oversized-cache-'));
  directories.push(directory);
  return directory;
}

/** A cache file as created before #3451: auto_vacuum NONE, padded to a size. */
function createLegacyCache(databasePath: string, paddingBytes: number): void {
  const database = new Database(databasePath);
  database.exec('CREATE TABLE padding(blob BLOB)');
  database.prepare('INSERT INTO padding VALUES (?)').run(Buffer.alloc(paddingBytes));
  database.close();
}
