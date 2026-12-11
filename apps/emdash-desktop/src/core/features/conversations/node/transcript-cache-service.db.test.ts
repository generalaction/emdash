import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TranscriptTurn } from '@emdash/core/runtimes/acp/api/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createTranscriptCacheService,
  transcriptCacheDatabasePath,
  transcriptCacheSqliteStore,
  TranscriptCacheService,
} from './transcript-cache-service';

function makeTurn(seq: number, text = `turn-${seq}`): TranscriptTurn {
  return {
    id: `conv:t${seq}`,
    seq,
    initiator: 'user',
    items: [
      {
        kind: 'message',
        id: `conv:t${seq}:u0`,
        seq: 0,
        role: 'user',
        text,
      },
    ],
  };
}

describe('TranscriptCacheService', () => {
  const dirs: string[] = [];
  const services: TranscriptCacheService[] = [];

  function tempDbPath(name = 'app.db'): string {
    const dir = mkdtempSync(join(tmpdir(), 'emdash-transcript-cache-'));
    dirs.push(dir);
    return transcriptCacheDatabasePath(join(dir, name));
  }

  afterEach(() => {
    for (const service of services.splice(0)) service.dispose();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('derives a sibling database path alongside the app DB', () => {
    expect(transcriptCacheDatabasePath('/tmp/emdash.db')).toBe('/tmp/emdash-transcript-cache.db');
    expect(transcriptCacheDatabasePath('/tmp/emdash')).toBe('/tmp/emdash-transcript-cache.db');
  });

  it('persists and reads back transcript snapshots with session mismatch protection', () => {
    const dbPath = tempDbPath();
    const service = createTranscriptCacheService({ databasePath: dbPath });
    services.push(service);

    const turns = [makeTurn(0, 'hello'), makeTurn(1, 'world')];
    service.saveSnapshot({
      conversationId: 'conv-1',
      sessionId: 'sess-1',
      turns,
      nextCursor: null,
      updatedAt: 10_000,
    });

    expect(service.getSnapshot('conv-1', 'sess-1')).toEqual({
      turns,
      nextCursor: null,
      sessionId: 'sess-1',
      updatedAt: 10_000,
    });
    // Different provider session id or brand-new unstarted conversation must miss.
    expect(service.getSnapshot('conv-1', 'sess-2')).toBeNull();
    expect(service.getSnapshot('conv-1', null)).toBeNull();

    // Snapshot saved before sessionId propagated still matches once sessionId is assigned.
    service.saveSnapshot({
      conversationId: 'conv-2',
      sessionId: null,
      turns: [makeTurn(0)],
      nextCursor: null,
      updatedAt: 10_001,
    });
    expect(service.getSnapshot('conv-2', 'sess-new')?.turns).toHaveLength(1);
  });

  it('persists verified empty snapshots and deletes rows only on explicit delete', () => {
    const dbPath = tempDbPath();
    const service = createTranscriptCacheService({ databasePath: dbPath });
    services.push(service);

    service.saveSnapshot({
      conversationId: 'conv-1',
      sessionId: 'sess-1',
      turns: [makeTurn(0)],
      nextCursor: null,
      generation: 'gen-1',
      historyRevision: 1,
      updatedAt: 10_000,
    });
    expect(service.getSnapshot('conv-1', 'sess-1')?.turns).toHaveLength(1);

    // Verified empty snapshot overwrites stale turns and remains readable as an empty cache hit.
    service.saveSnapshot({
      conversationId: 'conv-1',
      sessionId: 'sess-1',
      turns: [],
      nextCursor: null,
      generation: 'gen-2',
      historyRevision: 0,
      updatedAt: 10_005,
    });
    expect(service.getSnapshot('conv-1', 'sess-1')).toEqual({
      turns: [],
      nextCursor: null,
      sessionId: 'sess-1',
      updatedAt: 10_005,
    });

    service.saveSnapshot({
      conversationId: 'conv-2',
      sessionId: 'sess-2',
      turns: [makeTurn(0)],
      nextCursor: null,
    });
    service.delete('conv-2');
    expect(service.getSnapshot('conv-2', 'sess-2')).toBeNull();
  });

  it('fences stale older historyRevision writes on the same session and generation', () => {
    const dbPath = tempDbPath();
    const service = createTranscriptCacheService({ databasePath: dbPath });
    services.push(service);

    const newer = [makeTurn(0, 'first'), makeTurn(1, 'second')];
    const older = [makeTurn(0, 'first')];

    service.saveSnapshot({
      conversationId: 'conv-fence',
      sessionId: 'sess-1',
      turns: newer,
      nextCursor: null,
      generation: 'gen-1',
      historyRevision: 5,
      updatedAt: 20_000,
    });

    // Late out-of-order response from the same session + generation with lower revision is ignored.
    service.saveSnapshot({
      conversationId: 'conv-fence',
      sessionId: 'sess-1',
      turns: older,
      nextCursor: null,
      generation: 'gen-1',
      historyRevision: 3,
      updatedAt: 20_500,
    });
    expect(service.getSnapshot('conv-fence', 'sess-1')?.turns).toEqual(newer);

    // Higher revision on same generation updates cleanly.
    const newest = [...newer, makeTurn(2, 'third')];
    service.saveSnapshot({
      conversationId: 'conv-fence',
      sessionId: 'sess-1',
      turns: newest,
      nextCursor: null,
      generation: 'gen-1',
      historyRevision: 6,
      updatedAt: 21_000,
    });
    expect(service.getSnapshot('conv-fence', 'sess-1')?.turns).toEqual(newest);

    // Different generation (new activation) resets revision counter and updates cleanly.
    service.saveSnapshot({
      conversationId: 'conv-fence',
      sessionId: 'sess-1',
      turns: older,
      nextCursor: null,
      generation: 'gen-2',
      historyRevision: 1,
      updatedAt: 22_000,
    });
    expect(service.getSnapshot('conv-fence', 'sess-1')?.turns).toEqual(older);
  });

  it('trims oldest turns and updates nextCursor when a snapshot exceeds maxPayloadBytes', () => {
    const dbPath = tempDbPath();
    const handle = transcriptCacheSqliteStore.open(dbPath);
    const service = new TranscriptCacheService({ handle, maxPayloadBytes: 500 });
    services.push(service);

    const turns = [
      makeTurn(0, 'a'.repeat(180)),
      makeTurn(1, 'b'.repeat(180)),
      makeTurn(2, 'c'.repeat(180)),
    ];
    service.saveSnapshot({
      conversationId: 'conv-big',
      sessionId: 'sess-big',
      turns,
      nextCursor: null,
    });

    const cached = service.getSnapshot('conv-big', 'sess-big');
    expect(cached).not.toBeNull();
    expect(cached!.turns.length).toBeGreaterThan(0);
    expect(cached!.turns.length).toBeLessThan(turns.length);
    expect(cached!.turns.at(-1)?.seq).toBe(2);
    expect(cached!.nextCursor).toBe(cached!.turns[0]!.seq);
  });

  it('self-heals corrupt JSON rows and recreates corrupt database files on open', () => {
    const dbPath = tempDbPath();
    writeFileSync(dbPath, 'this is definitely not a sqlite database');
    const logger = { error: vi.fn() };
    const service = createTranscriptCacheService({ databasePath: dbPath, logger });
    services.push(service);
    expect(logger.error).toHaveBeenCalledOnce();

    service.saveSnapshot({
      conversationId: 'conv-ok',
      sessionId: 'sess-ok',
      turns: [makeTurn(0)],
      nextCursor: null,
    });
    expect(service.getSnapshot('conv-ok', 'sess-ok')?.turns).toHaveLength(1);

    // Corrupt a single row's JSON directly and verify getSnapshot returns null and deletes it.
    const handle = transcriptCacheSqliteStore.open(dbPath);
    try {
      handle.connection.run(
        `UPDATE transcript_snapshots SET turns_json = '{bad json' WHERE conversation_id = ?`,
        ['conv-ok']
      );
    } finally {
      handle.close();
    }
    expect(service.getSnapshot('conv-ok', 'sess-ok')).toBeNull();
  });

  it('prunes expired rows and enforces the maximum entry cap', () => {
    const dbPath = tempDbPath();
    const handle = transcriptCacheSqliteStore.open(dbPath);
    const service = new TranscriptCacheService({ handle, maxEntries: 2, staleMs: 1_000 });
    services.push(service);

    service.saveSnapshot({
      conversationId: 'expired',
      sessionId: null,
      turns: [makeTurn(0)],
      nextCursor: null,
      updatedAt: 1_000,
    });
    service.saveSnapshot({
      conversationId: 'older-valid',
      sessionId: null,
      turns: [makeTurn(0)],
      nextCursor: null,
      updatedAt: 5_000,
    });
    service.saveSnapshot({
      conversationId: 'newer-1',
      sessionId: null,
      turns: [makeTurn(0)],
      nextCursor: null,
      updatedAt: 5_500,
    });
    service.saveSnapshot({
      conversationId: 'newer-2',
      sessionId: null,
      turns: [makeTurn(0)],
      nextCursor: null,
      updatedAt: 5_800,
    });

    service.pruneStale(5_900);

    expect(service.getSnapshot('expired')).toBeNull();
    expect(service.getSnapshot('older-valid')).toBeNull();
    expect(service.getSnapshot('newer-1')).not.toBeNull();
    expect(service.getSnapshot('newer-2')).not.toBeNull();
  });

  it('enforces maxEntries immediately during saveSnapshot without waiting for pruneStale', () => {
    const dbPath = tempDbPath();
    const handle = transcriptCacheSqliteStore.open(dbPath);
    const service = new TranscriptCacheService({ handle, maxEntries: 2 });
    services.push(service);

    service.saveSnapshot({
      conversationId: 'c1',
      sessionId: null,
      turns: [makeTurn(0)],
      nextCursor: null,
      updatedAt: 1_000,
    });
    service.saveSnapshot({
      conversationId: 'c2',
      sessionId: null,
      turns: [makeTurn(0)],
      nextCursor: null,
      updatedAt: 2_000,
    });
    service.saveSnapshot({
      conversationId: 'c3',
      sessionId: null,
      turns: [makeTurn(0)],
      nextCursor: null,
      updatedAt: 3_000,
    });

    expect(service.getSnapshot('c1')).toBeNull();
    expect(service.getSnapshot('c2')).not.toBeNull();
    expect(service.getSnapshot('c3')).not.toBeNull();
  });

  it('marks cached snapshots stale without dropping turns and clears stale on saveSnapshot', () => {
    const dbPath = tempDbPath();
    const handle = transcriptCacheSqliteStore.open(dbPath);
    const service = new TranscriptCacheService({ handle });
    services.push(service);

    const turns = [makeTurn(0, 'turn 0')];
    service.saveSnapshot({
      conversationId: 'conv-stale',
      sessionId: 'sess-1',
      turns,
      nextCursor: null,
      updatedAt: 10_000,
    });
    expect(service.getSnapshot('conv-stale', 'sess-1')?.stale).toBeUndefined();

    service.markStale('conv-stale');
    const staleSnapshot = service.getSnapshot('conv-stale', 'sess-1');
    expect(staleSnapshot?.turns).toEqual(turns);
    expect(staleSnapshot?.stale).toBe(true);

    const refreshed = [makeTurn(0, 'turn 0'), makeTurn(1, 'turn 1')];
    service.saveSnapshot({
      conversationId: 'conv-stale',
      sessionId: 'sess-1',
      turns: refreshed,
      nextCursor: null,
      updatedAt: 20_000,
    });
    const freshSnapshot = service.getSnapshot('conv-stale', 'sess-1');
    expect(freshSnapshot?.turns).toEqual(refreshed);
    expect(freshSnapshot?.stale).toBeUndefined();

    service.saveSnapshot({
      conversationId: 'conv-stale',
      sessionId: 'sess-1',
      turns: refreshed,
      nextCursor: null,
      updatedAt: 25_000,
      stale: true,
    });
    expect(service.getSnapshot('conv-stale', 'sess-1')?.stale).toBe(true);
  });
});
