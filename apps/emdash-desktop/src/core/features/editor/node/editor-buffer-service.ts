import { rmSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import {
  decodeResourceUri,
  encodeResourceUri,
  type ResourceUri,
} from '@emdash/core/primitives/path/api';
import type { SqliteConnection, StoreHandle } from '@emdash/core/primitives/sqlite-store/api';
import {
  betterSqlite3Driver,
  defineDerivedSqliteStore,
  fingerprintDerivedSchema,
} from '@emdash/core/primitives/sqlite-store/node';

const BUFFER_STALE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
/**
 * The store is written on the main process. Another process holding its lock (a second
 * instance, a scanner, a backup tool) may block one call only this long.
 */
export const EDITOR_BUFFER_BUSY_TIMEOUT_MS = 200;

/**
 * Crash-recovery buffers live in their own SQLite database, independent of the
 * app DB and deliberately outside its Drizzle migration machinery: rows are
 * disposable crash-recovery artifacts, so the schema is self-managed as a
 * derived store — created on open and stamped via `PRAGMA user_version` with
 * this SQL's fingerprint; on any mismatch the database is dropped and
 * recreated wholesale (decided in the file-content-stack spec §8/§11).
 *
 * Keys are serialized ResourceUris (`emdash-file://v2/...`), so workspace
 * membership is not part of buffer identity and files outside any workspace
 * root are first-class rows.
 */
const schemaSql = `
  CREATE TABLE editor_buffers (
    uri TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    base_etag TEXT,
    updated_at INTEGER NOT NULL
  ) STRICT;
`;

export const editorBufferSqliteStore = defineDerivedSqliteStore({
  name: 'editor-buffers',
  driver: betterSqlite3Driver,
  version: fingerprintDerivedSchema(schemaSql),
  busyTimeoutMs: EDITOR_BUFFER_BUSY_TIMEOUT_MS,
  createSchema(connection) {
    connection.exec(schemaSql);
  },
});

/**
 * Resolves the buffer store's database file as a sibling of the app database
 * (mirrors the automations/file-search convention), so `EMDASH_DB_FILE`-style
 * overrides isolate this store together with the app DB.
 */
export function editorBufferDatabasePath(appDatabasePath: string): string {
  const extension = extname(appDatabasePath);
  const base = basename(appDatabasePath, extension);
  return join(dirname(appDatabasePath), `${base}-editor-buffers${extension || '.db'}`);
}

export type EditorBufferServiceDeps = {
  /** Null when the store could not be opened: backups are off and every call is a no-op. */
  handle: StoreHandle<SqliteConnection> | null;
  logger?: {
    error(message: string, error: unknown): void;
  };
};

export type EditorBufferEntry = { uri: ResourceUri; content: string };
/** `baseEtag`: the disk version the unsaved edit started from. */
export type EditorBufferBackup = { content: string; baseEtag?: string };

/**
 * Crash-recovery buffer store keyed by ResourceUri. Keys are canonicalized
 * (decoded and re-encoded) on every write and query so prefix enumeration
 * never depends on the caller's encoding.
 */
export class EditorBufferService {
  /** Clears the store refused; retried before any later write, on blur and at quit. */
  private readonly failedFileClears = new Set<ResourceUri>();
  private readonly failedFolderClears = new Set<ResourceUri>();
  private failureLogged = false;

  constructor(private readonly deps: EditorBufferServiceDeps) {}

  async saveBuffer(uri: ResourceUri, content: string, baseEtag?: string): Promise<void> {
    if (!this.deps.handle) return;
    const key = canonicalResourceUri(uri);
    const hadFailedClear = this.failedFileClears.delete(key);
    const saved = this.attempt((connection) =>
      connection.run(
        `INSERT INTO editor_buffers (uri, content, base_etag, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (uri) DO UPDATE SET content = excluded.content,
           base_etag = excluded.base_etag, updated_at = excluded.updated_at`,
        [key, content, baseEtag ?? null, Date.now()]
      )
    );
    if (saved) return;
    if (hadFailedClear) this.failedFileClears.add(key);
    throw new Error('The unsaved-editor backup store is busy');
  }

  /** A failed read rejects, so the caller retries rather than taking it for "no backup". */
  async getBuffer(uri: ResourceUri): Promise<EditorBufferBackup | null> {
    const key = canonicalResourceUri(uri);
    const handle = this.deps.handle;
    if (!handle || this.clearIsPending(key)) return null;
    let row: { content: string; baseEtag: string | null } | undefined;
    try {
      [row] = handle.connection.all<{ content: string; baseEtag: string | null }>(
        `SELECT content, base_etag AS baseEtag FROM editor_buffers WHERE uri = ?`,
        [key]
      );
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
    if (!row) return null;
    return row.baseEtag === null
      ? { content: row.content }
      : { content: row.content, baseEtag: row.baseEtag };
  }

  /** Removes every buffer for files under `root` (a deleted task's workspace). */
  async clearBuffersUnder(root: ResourceUri): Promise<void> {
    const key = canonicalResourceUri(root);
    if (this.attempt((connection) => runClear(connection, key, 'folder'))) return;
    if (!this.deps.handle) return;
    this.failedFolderClears.add(key);
    for (const file of this.failedFileClears) {
      if (file.startsWith(`${key}/`)) this.failedFileClears.delete(file);
    }
  }

  async clearBuffer(uri: ResourceUri): Promise<void> {
    const key = canonicalResourceUri(uri);
    if (this.attempt((connection) => runClear(connection, key, 'file'))) return;
    if (this.deps.handle && !this.clearIsPending(key)) this.failedFileClears.add(key);
  }

  /** Runs every failed clear in one transaction (one busy wait); false if still pending. */
  retryFailedClears(): boolean {
    const handle = this.deps.handle;
    if (!handle || (this.failedFileClears.size === 0 && this.failedFolderClears.size === 0)) {
      return true;
    }
    try {
      handle.transaction(() => {
        for (const folder of this.failedFolderClears) runClear(handle.connection, folder, 'folder');
        for (const file of this.failedFileClears) runClear(handle.connection, file, 'file');
      });
    } catch (error) {
      this.noteFailure(error);
      return false;
    }
    this.failedFileClears.clear();
    this.failedFolderClears.clear();
    return true;
  }

  /**
   * Lists persisted buffers. With `root`, returns only buffers for files
   * strictly under that root ResourceUri (same host, path prefix on segment
   * boundaries); without it, returns every buffer — including files outside
   * any workspace root.
   */
  async listBuffers(root?: ResourceUri): Promise<EditorBufferEntry[]> {
    if (!this.deps.handle) return [];
    if (root === undefined) {
      return this.deps.handle.connection.all<EditorBufferEntry>(
        `SELECT uri, content FROM editor_buffers`
      );
    }
    // ResourceUri segments are percent-encoded, so `/` only occurs as the
    // segment separator and a `<root>/` prefix match is boundary-safe. Uses
    // substr() rather than LIKE because percent-encoding puts `%` in keys.
    const prefix = `${canonicalResourceUri(root)}/`;
    return this.deps.handle.connection.all<EditorBufferEntry>(
      `SELECT uri, content FROM editor_buffers WHERE substr(uri, 1, ?) = ?`,
      [prefix.length, prefix]
    );
  }

  async pruneStale(): Promise<void> {
    if (!this.deps.handle) return;
    try {
      const cutoff = Date.now() - BUFFER_STALE_MS;
      this.deps.handle.connection.run(`DELETE FROM editor_buffers WHERE updated_at < ?`, [cutoff]);
    } catch (e) {
      this.deps.logger?.error('Failed to prune stale editor buffers:', e);
    }
  }

  dispose(): void {
    this.deps.handle?.close();
  }

  private clearIsPending(key: ResourceUri): boolean {
    if (this.failedFileClears.has(key)) return true;
    for (const folder of this.failedFolderClears) {
      if (key.startsWith(`${folder}/`)) return true;
    }
    return false;
  }

  /** Runs one write after any failed clears, so a retried clear never removes a newer row. */
  private attempt(operation: (connection: SqliteConnection) => void): boolean {
    const handle = this.deps.handle;
    if (!handle || !this.retryFailedClears()) return false;
    try {
      operation(handle.connection);
      return true;
    } catch (error) {
      this.noteFailure(error);
      return false;
    }
  }

  private noteFailure(error: unknown): void {
    if (this.failureLogged) return;
    this.failureLogged = true;
    this.deps.logger?.error(
      'Unsaved-editor backup store is locked or failing; its writes are retried:',
      error
    );
  }
}

function runClear(connection: SqliteConnection, key: ResourceUri, scope: 'file' | 'folder'): void {
  if (scope === 'file') {
    connection.run(`DELETE FROM editor_buffers WHERE uri = ?`, [key]);
    return;
  }
  const prefix = `${key}/`;
  connection.run(`DELETE FROM editor_buffers WHERE substr(uri, 1, ?) = ?`, [prefix.length, prefix]);
}

function canonicalResourceUri(uri: ResourceUri): ResourceUri {
  const decoded = decodeResourceUri(uri);
  if (!decoded.success) throw new Error(decoded.error.message);
  return encodeResourceUri(decoded.data);
}

/**
 * Opens the backup store without ever failing the caller. Only a file SQLite reports as not a
 * database or corrupt is deleted and created again. Any other failure (a lock held by another
 * process or a scanner, read-only, permissions, disk full, I/O) leaves every file exactly as it
 * is, because it may hold the only copy of unsaved edits: backups are off for this run. The
 * reason is logged once.
 */
export function createEditorBufferService(options: {
  databasePath: string;
  logger?: EditorBufferServiceDeps['logger'];
}): EditorBufferService {
  const { databasePath, logger } = options;
  const disabled = (error: unknown) => {
    logger?.error('Unsaved-editor backups are off for this run; the store was left as is:', error);
    return new EditorBufferService({ handle: null, logger });
  };
  try {
    return new EditorBufferService({ handle: editorBufferSqliteStore.open(databasePath), logger });
  } catch (openError) {
    if (!isCorruptDatabaseError(openError)) return disabled(openError);
    try {
      for (const suffix of ['', '-wal', '-shm'])
        rmSync(`${databasePath}${suffix}`, { force: true });
      const handle = editorBufferSqliteStore.open(databasePath);
      logger?.error('Unsaved-editor backup store was corrupt and has been recreated:', openError);
      return new EditorBufferService({ handle, logger });
    } catch (rebuildError) {
      return disabled(rebuildError);
    }
  }
}

function isCorruptDatabaseError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    typeof code === 'string' && (code === 'SQLITE_NOTADB' || code.startsWith('SQLITE_CORRUPT'))
  );
}
