import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import {
  encodeResourceUri,
  hostFileRef,
  parseAbsolute,
  type ResourceUri,
} from '@emdash/core/primitives/path/api';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createEditorBufferService,
  editorBufferDatabasePath,
  editorBufferSqliteStore,
  type EditorBufferService,
} from './editor-buffer-service';

const REMOTE_HOST = hostRef('remote', 'ssh-1');

function uriFor(path: string, host: HostRef = LOCAL_HOST_REF): ResourceUri {
  const parsed = parseAbsolute(path, {
    profile: { style: 'posix', unicodeNormalization: 'preserve' },
  });
  if (!parsed.success) throw new Error(parsed.error.message);
  return encodeResourceUri(hostFileRef(host, parsed.data));
}

describe('editorBufferDatabasePath', () => {
  it('keeps the buffer store beside and scoped to the app database', () => {
    expect(editorBufferDatabasePath('/tmp/emdash-scratch.db')).toBe(
      join('/tmp', 'emdash-scratch-editor-buffers.db')
    );
    expect(editorBufferDatabasePath('/tmp/scratch')).toBe(
      join('/tmp', 'scratch-editor-buffers.db')
    );
  });
});

describe('EditorBufferService', () => {
  let directory: string;
  let databasePath: string;
  let service: EditorBufferService;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'emdash-editor-buffers-'));
    databasePath = join(directory, 'editor-buffers.db');
    service = createEditorBufferService({ databasePath });
  });

  afterEach(async () => {
    service.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  it('saves, upserts, and clears buffers keyed by ResourceUri', async () => {
    const uri = uriFor('/repo/src/index.ts');

    await service.saveBuffer(uri, 'first');
    await service.saveBuffer(uri, 'second');

    await expect(service.getBuffer(uri)).resolves.toEqual({ content: 'second' });

    await service.clearBuffer(uri);
    await expect(service.getBuffer(uri)).resolves.toBeNull();
  });

  it('returns one buffer with the disk version its edit started from', async () => {
    const uri = uriFor('/repo/src/index.ts');
    await expect(service.getBuffer(uri)).resolves.toBeNull();

    await service.saveBuffer(uri, 'edited', 'sha256:abc');
    await expect(service.getBuffer(uri)).resolves.toEqual({
      content: 'edited',
      baseEtag: 'sha256:abc',
    });

    await service.saveBuffer(uri, 'edited again');
    await expect(service.getBuffer(uri)).resolves.toEqual({ content: 'edited again' });
  });

  it('clears buffers under a root only, on that root host', async () => {
    const inside = uriFor('/repo/src/index.ts');
    const sibling = uriFor('/repo-other/src/index.ts');
    const remote = uriFor('/repo/src/index.ts', REMOTE_HOST);
    await service.saveBuffer(inside, 'a');
    await service.saveBuffer(sibling, 'b');
    await service.saveBuffer(remote, 'c');

    await service.clearBuffersUnder(uriFor('/repo'));

    await expect(service.getBuffer(inside)).resolves.toBeNull();
    await expect(service.getBuffer(sibling)).resolves.toEqual({ content: 'b' });
    await expect(service.getBuffer(remote)).resolves.toEqual({ content: 'c' });
  });

  it('treats percent-encoded characters literally in prefix matching', async () => {
    const spaced = uriFor('/repo dir/my file.ts');
    const decoy = uriFor('/repoXdirY/my file.ts');
    await service.saveBuffer(spaced, 'spaced');
    await service.saveBuffer(decoy, 'decoy');

    await service.clearBuffersUnder(uriFor('/repo dir'));

    await expect(service.getBuffer(spaced)).resolves.toBeNull();
    await expect(service.getBuffer(decoy)).resolves.toEqual({ content: 'decoy' });
  });

  it('prunes stale buffers', async () => {
    const fresh = uriFor('/repo/fresh.ts');
    const stale = uriFor('/repo/stale.ts');
    await service.saveBuffer(fresh, 'fresh');
    await service.saveBuffer(stale, 'stale');
    service.dispose();

    const tamper = editorBufferSqliteStore.open(databasePath);
    tamper.connection.run(`UPDATE editor_buffers SET updated_at = 0 WHERE uri = ?`, [
      stale as string,
    ]);
    tamper.close();
    service = createEditorBufferService({ databasePath });

    await service.pruneStale();

    await expect(service.getBuffer(fresh)).resolves.toEqual({ content: 'fresh' });
    await expect(service.getBuffer(stale)).resolves.toBeNull();
  });

  describe('a store that cannot be opened never stops the app', () => {
    it('recreates a corrupt file and keeps working', async () => {
      service.dispose();
      await writeFile(databasePath, 'this is not a database file, just bytes');
      const logger = { error: vi.fn() };

      service = createEditorBufferService({ databasePath, logger });

      const uri = uriFor('/repo/file.ts');
      await service.saveBuffer(uri, 'kept');
      await expect(service.getBuffer(uri)).resolves.toEqual({ content: 'kept' });
      expect(logger.error).toHaveBeenCalledOnce();
    });

    it('leaves a read-only store alone and runs without backups', async () => {
      const uri = uriFor('/repo/file.ts');
      await service.saveBuffer(uri, 'precious');
      service.dispose();
      const old = editorBufferSqliteStore.open(databasePath);
      old.connection.exec('PRAGMA user_version = 1');
      old.close();
      await chmod(databasePath, 0o444);
      const logger = { error: vi.fn() };

      service = createEditorBufferService({ databasePath, logger });

      await expect(service.getBuffer(uri)).resolves.toBeNull();
      expect(logger.error).toHaveBeenCalledOnce();
      service.dispose();
      await chmod(databasePath, 0o644);
      const raw = new Database(databasePath, { readonly: true });
      // Untouched: still the old schema version, with the row.
      expect(raw.pragma('user_version', { simple: true })).toBe(1);
      expect(raw.prepare('SELECT content FROM editor_buffers').all()).toEqual([
        { content: 'precious' },
      ]);
      raw.close();
      service = createEditorBufferService({ databasePath });
    });

    it('keeps a locked healthy store and its rows, and starts without backups', async () => {
      const uri = uriFor('/repo/file.ts');
      await service.saveBuffer(uri, 'precious');
      service.dispose();
      // Another process (a second instance, a scanner) holds the file exclusively.
      const holder = new Database(databasePath, { timeout: 0 });
      holder.pragma('locking_mode = EXCLUSIVE');
      holder.exec('BEGIN EXCLUSIVE');
      const logger = { error: vi.fn() };

      service = createEditorBufferService({ databasePath, logger });

      await expect(service.getBuffer(uri)).resolves.toBeNull();
      expect(logger.error).toHaveBeenCalledOnce();
      holder.exec('ROLLBACK');
      holder.close();
      service.dispose();
      service = createEditorBufferService({ databasePath });
      await expect(service.getBuffer(uri)).resolves.toEqual({ content: 'precious' });
    });

    it('turns backups off when the file cannot be created at all', async () => {
      service.dispose();
      // A directory where the file should be: it can be neither opened nor removed.
      await rm(databasePath, { force: true });
      await mkdir(databasePath);
      await writeFile(join(databasePath, 'keep'), 'x');
      const logger = { error: vi.fn() };

      service = createEditorBufferService({ databasePath, logger });

      const uri = uriFor('/repo/file.ts');
      await expect(service.saveBuffer(uri, 'lost')).resolves.toBeUndefined();
      await expect(service.getBuffer(uri)).resolves.toBeNull();
      await expect(service.clearBuffersUnder(uriFor('/repo'))).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledOnce();
    });
  });

  describe('another process holding the lock never blocks or loses a clear', () => {
    const BOUND_MS = 300;
    let holder: Database.Database | undefined;
    const lock = () => {
      // Like a second instance in the middle of a write: it holds the write lock.
      holder = new Database(databasePath, { timeout: 1_000 });
      holder.exec('BEGIN EXCLUSIVE');
    };
    const unlock = () => {
      holder?.exec('ROLLBACK');
      holder?.close();
      holder = undefined;
    };
    const timed = async (call: () => unknown) => {
      const started = performance.now();
      await call();
      return performance.now() - started;
    };

    afterEach(() => {
      unlock();
    });

    it('refuses each write within the bound instead of blocking, and logs once', async () => {
      service.dispose();
      const logger = { error: vi.fn() };
      service = createEditorBufferService({ databasePath, logger });
      const uri = uriFor('/repo/file.ts');
      lock();
      const refused = (call: () => Promise<void>) => timed(() => call().catch(() => undefined));

      expect(await refused(() => service.saveBuffer(uri, 'typed'))).toBeLessThan(BOUND_MS);
      expect(await refused(() => service.saveBuffer(uri, 'typed more'))).toBeLessThan(BOUND_MS);
      await expect(service.saveBuffer(uri, 'again')).rejects.toThrow();
      expect(await timed(() => service.clearBuffer(uri))).toBeLessThan(BOUND_MS);
      expect(logger.error).toHaveBeenCalledOnce();
    });

    it('never offers back text whose clear failed, and clears it once the lock is gone', async () => {
      const uri = uriFor('/repo/file.ts');
      await service.saveBuffer(uri, 'discarded');
      lock();

      await service.clearBuffer(uri);
      await expect(service.getBuffer(uri)).resolves.toBeNull();

      unlock();
      await service.saveBuffer(uriFor('/repo/other.ts'), 'other');
      service.dispose();
      service = createEditorBufferService({ databasePath });
      await expect(service.getBuffer(uri)).resolves.toBeNull();
    });

    it('retries a failed clear at quit, within the bound while still locked', async () => {
      const uri = uriFor('/repo/file.ts');
      await service.saveBuffer(uri, 'discarded');
      lock();
      await service.clearBuffer(uri);

      expect(await timed(() => service.retryFailedClears())).toBeLessThan(BOUND_MS);

      unlock();
      expect(service.retryFailedClears()).toBe(true);
      service.dispose();
      service = createEditorBufferService({ databasePath });
      await expect(service.getBuffer(uri)).resolves.toBeNull();
    });

    it('reads an existing backup within the bound while writes are refused', async () => {
      const other = uriFor('/repo/other.ts');
      await service.saveBuffer(other, 'unsaved elsewhere');
      lock();
      await expect(service.saveBuffer(uriFor('/repo/file.ts'), 'typed')).rejects.toThrow();

      let read: unknown;
      expect(await timed(async () => (read = await service.getBuffer(other)))).toBeLessThan(
        BOUND_MS
      );
      expect(read).toEqual({ content: 'unsaved elsewhere' });
    });

    it('never lets a retried folder clear remove a backup written after it', async () => {
      const old = uriFor('/repo/wt/a.ts');
      await service.saveBuffer(old, 'old task edit');
      lock();
      await service.clearBuffersUnder(uriFor('/repo/wt')); // the task was deleted; queued
      unlock();

      // The worktree path is reused and a file there is edited.
      const fresh = uriFor('/repo/wt/b.ts');
      await service.saveBuffer(fresh, 'new edit');
      service.retryFailedClears();

      await expect(service.getBuffer(fresh)).resolves.toEqual({ content: 'new edit' });
      await expect(service.getBuffer(old)).resolves.toBeNull();
    });

    it('forgets a failed clear once a newer backup for the same file is written', async () => {
      const uri = uriFor('/repo/file.ts');
      await service.saveBuffer(uri, 'old');
      lock();
      await service.clearBuffer(uri);
      unlock();

      await service.saveBuffer(uri, 'newer');

      await expect(service.getBuffer(uri)).resolves.toEqual({ content: 'newer' });
    });
  });

  it('drops and recreates the store on a user_version mismatch', async () => {
    const uri = uriFor('/repo/file.ts');
    await service.saveBuffer(uri, 'dirty');
    service.dispose();

    const tamper = editorBufferSqliteStore.open(databasePath);
    tamper.connection.exec('PRAGMA user_version = 1');
    tamper.close();
    service = createEditorBufferService({ databasePath });

    await expect(service.getBuffer(uri)).resolves.toBeNull();
    await service.saveBuffer(uri, 'fresh start');
    await expect(service.getBuffer(uri)).resolves.toEqual({ content: 'fresh start' });
  });
});
