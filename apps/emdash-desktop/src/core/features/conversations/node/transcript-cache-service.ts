import { rmSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { SqliteConnection, StoreHandle } from '@emdash/core/primitives/sqlite-store/api';
import {
  betterSqlite3Driver,
  defineDerivedSqliteStore,
  fingerprintDerivedSchema,
} from '@emdash/core/primitives/sqlite-store/node';
import { transcriptTurnSchema, type TranscriptTurn } from '@emdash/core/runtimes/acp/api/client';
import { z } from 'zod';

const TRANSCRIPT_CACHE_STALE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const TRANSCRIPT_CACHE_MAX_ENTRIES = 500;
const TRANSCRIPT_CACHE_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024; // 8 MiB per snapshot

/**
 * The store runs on the main process and holds disposable cached transcripts.
 * Keep SQLite lock waits strictly bounded so cache I/O never stalls interactive UX.
 */
export const TRANSCRIPT_CACHE_BUSY_TIMEOUT_MS = 200;

const transcriptTurnsSchema = z.array(transcriptTurnSchema);

/**
 * Cached latest-page ACP transcript snapshots live in their own derived SQLite
 * database alongside the app DB, outside Drizzle migrations. On schema mismatch
 * the derived store drops and recreates itself automatically.
 */
const schemaSql = `
  CREATE TABLE transcript_snapshots (
    conversation_id TEXT PRIMARY KEY,
    session_id TEXT,
    generation TEXT,
    history_revision INTEGER,
    turns_json TEXT NOT NULL,
    turn_count INTEGER NOT NULL,
    last_turn_seq INTEGER,
    next_cursor INTEGER,
    updated_at INTEGER NOT NULL,
    stale INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX idx_transcript_snapshots_updated_at
    ON transcript_snapshots (updated_at);
`;

export const transcriptCacheSqliteStore = defineDerivedSqliteStore({
  name: 'transcript-cache',
  driver: betterSqlite3Driver,
  version: fingerprintDerivedSchema(schemaSql),
  busyTimeoutMs: TRANSCRIPT_CACHE_BUSY_TIMEOUT_MS,
  createSchema(connection) {
    connection.exec(schemaSql);
  },
});

/**
 * Resolves the transcript cache DB file as a sibling of the app database so
 * `EMDASH_DB_FILE` isolates the cache together with the app DB.
 */
export function transcriptCacheDatabasePath(appDatabasePath: string): string {
  const extension = extname(appDatabasePath);
  const base = basename(appDatabasePath, extension);
  return join(dirname(appDatabasePath), `${base}-transcript-cache${extension || '.db'}`);
}

export type CachedTranscriptSnapshot = {
  turns: TranscriptTurn[];
  nextCursor: number | null;
  sessionId: string | null;
  updatedAt: number;
  stale?: boolean;
};

export type SaveTranscriptSnapshotInput = {
  conversationId: string;
  sessionId: string | null;
  turns: readonly TranscriptTurn[];
  nextCursor: number | null;
  generation?: string | null;
  historyRevision?: number | null;
  updatedAt?: number;
  stale?: boolean;
};

export type TranscriptCacheServiceDeps = {
  /** Null when the store could not be opened: cache reads miss and writes are no-ops. */
  handle: StoreHandle<SqliteConnection> | null;
  maxEntries?: number;
  maxPayloadBytes?: number;
  staleMs?: number;
  logger?: {
    error(message: string, error: unknown): void;
  };
};

type SnapshotRow = {
  sessionId: string | null;
  turnsJson: string;
  nextCursor: number | null;
  updatedAt: number;
  stale: number;
};

export class TranscriptCacheService {
  private failureLogged = false;
  private readonly maxEntries: number;
  private readonly maxPayloadBytes: number;
  private readonly staleMs: number;

  constructor(private readonly deps: TranscriptCacheServiceDeps) {
    this.maxEntries = deps.maxEntries ?? TRANSCRIPT_CACHE_MAX_ENTRIES;
    this.maxPayloadBytes = deps.maxPayloadBytes ?? TRANSCRIPT_CACHE_MAX_PAYLOAD_BYTES;
    this.staleMs = deps.staleMs ?? TRANSCRIPT_CACHE_STALE_MS;
  }

  /**
   * Returns the cached transcript snapshot for `conversationId`, or `null` on miss,
   * session mismatch, or corrupt data. Never throws.
   */
  getSnapshot(
    conversationId: string,
    expectedSessionId?: string | null
  ): CachedTranscriptSnapshot | null {
    const handle = this.deps.handle;
    if (!handle) return null;
    let row: SnapshotRow | undefined;
    try {
      [row] = handle.connection.all<SnapshotRow>(
        `SELECT session_id AS sessionId,
                turns_json AS turnsJson,
                next_cursor AS nextCursor,
                updated_at AS updatedAt,
                stale AS stale
           FROM transcript_snapshots
          WHERE conversation_id = ?`,
        [conversationId]
      );
    } catch (error) {
      this.noteFailure(error);
      return null;
    }
    if (!row) return null;
    if (expectedSessionId === null && row.sessionId !== null) return null;
    if (
      typeof expectedSessionId === 'string' &&
      row.sessionId !== null &&
      row.sessionId !== expectedSessionId
    ) {
      return null;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(row.turnsJson);
    } catch {
      this.delete(conversationId);
      return null;
    }
    const validated = transcriptTurnsSchema.safeParse(parsedJson);
    if (!validated.success) {
      this.delete(conversationId);
      return null;
    }
    return {
      turns: validated.data,
      nextCursor: row.nextCursor,
      sessionId: row.sessionId,
      updatedAt: row.updatedAt,
      ...(row.stale === 1 ? { stale: true } : {}),
    };
  }

  /**
   * Persists the latest committed turns (including verified empty transcripts)
   * for a conversation. Writes for the same `(session_id, generation)` are fenced
   * by `history_revision` so a late older response cannot overwrite a newer page.
   */
  saveSnapshot(input: SaveTranscriptSnapshotInput): void {
    const handle = this.deps.handle;
    if (!handle) return;

    const bounded =
      input.turns.length === 0
        ? { turns: [] as readonly TranscriptTurn[], turnsJson: '[]', nextCursor: null }
        : fitTurnsToByteLimit(input.turns, input.nextCursor, this.maxPayloadBytes);
    if (!bounded) {
      this.delete(input.conversationId);
      return;
    }

    const lastTurnSeq = bounded.turns.at(-1)?.seq ?? null;
    const updatedAt = input.updatedAt ?? Date.now();
    const generation = input.generation ?? null;
    const historyRevision = input.historyRevision ?? null;
    const stale = input.stale ? 1 : 0;
    try {
      handle.transaction(() => {
        handle.connection.run(
          `INSERT INTO transcript_snapshots (
             conversation_id,
             session_id,
             generation,
             history_revision,
             turns_json,
             turn_count,
             last_turn_seq,
             next_cursor,
             updated_at,
             stale
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (conversation_id) DO UPDATE SET
             session_id = excluded.session_id,
             generation = excluded.generation,
             history_revision = excluded.history_revision,
             turns_json = excluded.turns_json,
             turn_count = excluded.turn_count,
             last_turn_seq = excluded.last_turn_seq,
             next_cursor = excluded.next_cursor,
             updated_at = excluded.updated_at,
             stale = excluded.stale
           WHERE NOT (
             transcript_snapshots.session_id IS excluded.session_id
             AND transcript_snapshots.generation IS NOT NULL
             AND excluded.generation IS NOT NULL
             AND transcript_snapshots.generation = excluded.generation
             AND transcript_snapshots.history_revision IS NOT NULL
             AND excluded.history_revision IS NOT NULL
             AND transcript_snapshots.history_revision > excluded.history_revision
           )`,
          [
            input.conversationId,
            input.sessionId,
            generation,
            historyRevision,
            bounded.turnsJson,
            bounded.turns.length,
            lastTurnSeq,
            bounded.nextCursor,
            updatedAt,
            stale,
          ]
        );
        handle.connection.run(
          `DELETE FROM transcript_snapshots
            WHERE conversation_id NOT IN (
              SELECT conversation_id
                FROM transcript_snapshots
               ORDER BY updated_at DESC, rowid DESC
               LIMIT ?
            )`,
          [this.maxEntries]
        );
      });
    } catch (error) {
      this.noteFailure(error);
    }
  }

  markStale(conversationId: string): void {
    const handle = this.deps.handle;
    if (!handle) return;
    try {
      handle.connection.run(
        `UPDATE transcript_snapshots
            SET stale = 1
          WHERE conversation_id = ?`,
        [conversationId]
      );
    } catch (error) {
      this.noteFailure(error);
    }
  }

  delete(conversationId: string): void {
    const handle = this.deps.handle;
    if (!handle) return;
    try {
      handle.connection.run(`DELETE FROM transcript_snapshots WHERE conversation_id = ?`, [
        conversationId,
      ]);
    } catch (error) {
      this.noteFailure(error);
    }
  }

  pruneStale(now = Date.now()): void {
    const handle = this.deps.handle;
    if (!handle) return;
    try {
      const cutoff = now - this.staleMs;
      handle.transaction(() => {
        handle.connection.run(`DELETE FROM transcript_snapshots WHERE updated_at < ?`, [cutoff]);
        handle.connection.run(
          `DELETE FROM transcript_snapshots
            WHERE conversation_id NOT IN (
              SELECT conversation_id
                FROM transcript_snapshots
               ORDER BY updated_at DESC, rowid DESC
               LIMIT ?
            )`,
          [this.maxEntries]
        );
      });
    } catch (error) {
      this.noteFailure(error);
    }
  }

  dispose(): void {
    this.deps.handle?.close();
  }

  private noteFailure(error: unknown): void {
    if (this.failureLogged) return;
    this.failureLogged = true;
    this.deps.logger?.error(
      'Transcript snapshot cache store is locked or failing; reads will miss:',
      error
    );
  }
}

function fitTurnsToByteLimit(
  turns: readonly TranscriptTurn[],
  nextCursor: number | null,
  maxBytes: number
): { turns: readonly TranscriptTurn[]; turnsJson: string; nextCursor: number | null } | null {
  let start = 0;
  while (start < turns.length) {
    const slice = start === 0 ? turns : turns.slice(start);
    const turnsJson = JSON.stringify(slice);
    if (Buffer.byteLength(turnsJson, 'utf8') <= maxBytes) {
      return {
        turns: slice,
        turnsJson,
        nextCursor: start === 0 ? nextCursor : (slice[0]?.seq ?? nextCursor),
      };
    }
    // Trim half of the remaining prefix when oversized so huge turns converge in O(log N).
    const step = Math.max(1, Math.floor((turns.length - start) / 2));
    start += step;
  }
  return null;
}

/**
 * Opens the disposable transcript cache store without ever failing app startup.
 * Corrupt database files are deleted and recreated; any other open failure
 * disables caching for the current run.
 */
export function createTranscriptCacheService(options: {
  databasePath: string;
  logger?: TranscriptCacheServiceDeps['logger'];
}): TranscriptCacheService {
  const { databasePath, logger } = options;
  const disabled = (error: unknown) => {
    logger?.error('Transcript snapshot cache is off for this run:', error);
    return new TranscriptCacheService({ handle: null, logger });
  };
  try {
    return new TranscriptCacheService({
      handle: transcriptCacheSqliteStore.open(databasePath),
      logger,
    });
  } catch (openError) {
    if (!isCorruptDatabaseError(openError)) return disabled(openError);
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        rmSync(`${databasePath}${suffix}`, { force: true });
      }
      const handle = transcriptCacheSqliteStore.open(databasePath);
      logger?.error('Transcript snapshot cache was corrupt and has been recreated:', openError);
      return new TranscriptCacheService({ handle, logger });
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
