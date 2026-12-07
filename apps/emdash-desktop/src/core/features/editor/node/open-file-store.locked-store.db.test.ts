// The open-file store against the real unsaved-buffer backup store while another process holds
// that store's write lock (a second instance, a scanner, a backup tool): writes and clears are
// refused for the busy timeout, and nothing typed, saved or discarded may be lost or come back.
//
// A held write lock does not block WAL readers, and with the store open another connection
// cannot take a reader-blocking lock, so where a test needs a failed backup lookup, the store's
// own SQLite read fails once with SQLITE_BUSY; the service handles it as it would a real one.
// Every write and clear goes to the real store.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeResourceUri, type ResourceUri } from '@emdash/core/primitives/path/api';
import type { FileContentModel } from '@emdash/core/runtimes/files/api';
import { err, ok } from '@emdash/shared';
import { createManualClock, type ManualClock } from '@emdash/shared/testing';
import { stableStringify } from '@emdash/shared/util';
import { defineContract } from '@emdash/wire/rpc';
import { cell, expose, snapshot, type Cell } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filesWireContract, type FilesContentKey } from '@core/features/files/api';
import { hostFileRefFromNativePath, portablePath } from '@core/primitives/desktop-runtime/api';
import type { FacetDescriptor, FacetHandle } from '../api/browser/open-file-store/facet-handle';
import {
  BACKUP_LOOKUP_RETRY_MS,
  BUFFER_AUTOSAVE_DEBOUNCE_MS,
  OpenFileStore,
  type OpenFileEntry,
} from '../api/browser/open-file-store/open-file-store';
import { createEditorBufferService, type EditorBufferService } from './editor-buffer-service';

const wireClient = vi.hoisted(() => ({ current: undefined as unknown }));
const editorClient = vi.hoisted(() => ({ current: undefined as unknown }));
const toastInfo = vi.hoisted(() => vi.fn());

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => wireClient.current,
}));
vi.mock('@core/features/editor/api/browser/client', () => ({
  getEditorClient: async () => editorClient.current,
}));
vi.mock('@emdash/ui/react/primitives', () => ({ toast: { info: toastInfo } }));

const BUFFER = { kind: 'buffer' } as const;
const DISK = { kind: 'disk' } as const;

class FakeFacetHandle implements FacetHandle {
  private text: string;
  private readonly listeners = new Set<() => void>();
  constructor(descriptor: FacetDescriptor) {
    this.text = descriptor.initialText;
  }
  getText(): string {
    return this.text;
  }
  setReadOnly(): void {}
  setText(text: string): void {
    if (text === this.text) return;
    this.text = text;
    for (const listener of [...this.listeners]) listener();
  }
  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

function textContent(content: string, etag: string): FileContentModel {
  return {
    kind: 'text',
    path: portablePath('file.ts'),
    etag,
    byteSize: content.length,
    readonly: false,
    content,
    eol: 'lf',
  };
}

const settle = async (turns = 200) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

let directory: string;
let databasePath: string;
let service: EditorBufferService;
let holder: Database.Database | undefined;
/** Makes the store's next SQLite read fail as a reader-blocking lock would. */
function failNextLookup(): void {
  const connection = (
    service as unknown as {
      deps: { handle: { connection: { all: (...args: never[]) => unknown } } };
    }
  ).deps.handle.connection;
  const all = connection.all;
  connection.all = () => {
    connection.all = all;
    throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  };
}
const stores: OpenFileStore[] = [];
let writeAttempts = 0;

/** One run of the app: an open-file store over the files wire, backed by the real service. */
function startApp(disk: Map<string, Cell<FileContentModel | undefined>>) {
  const clock: ManualClock = createManualClock();
  const cellFor = (key: FilesContentKey) => {
    const id = stableStringify(key);
    let existing = disk.get(id);
    if (!existing) {
      existing = cell<FileContentModel | undefined>(undefined);
      existing.set(undefined, { status: 'loading', notify: false });
      disk.set(id, existing);
    }
    return existing;
  };
  let writes = 0;
  const provider = expose(
    filesWireContract.content,
    { content: (key) => cellFor(key) },
    {
      lingerMs: 0,
      mutations: {
        write: async (context) => {
          const contentCell = cellFor(context.key);
          const current = snapshot(contentCell).value;
          const etag = current?.kind === 'text' ? current.etag : '';
          const precondition = context.input.precondition;
          if (precondition.kind === 'etag' && precondition.etag !== etag) {
            return err({
              type: 'etag-mismatch' as const,
              path: 'file.ts',
              expected: precondition.etag,
              actual: etag,
            });
          }
          writes += 1;
          const revision = contentCell.update(
            () => textContent(context.input.content, `write-${writes}`),
            { mutationIds: [context.mutationId] }
          );
          await context.observed('content', revision);
          return ok(undefined);
        },
      },
    }
  );
  wireClient.current = createTestWire(defineContract({ content: filesWireContract.content }), {
    content: provider,
  }).client;
  editorClient.current = {
    saveBuffer: (input: { uri: ResourceUri; content: string; baseEtag?: string }) => {
      writeAttempts += 1;
      return service.saveBuffer(input.uri, input.content, input.baseEtag);
    },
    clearBuffer: (input: { uri: ResourceUri }) => service.clearBuffer(input.uri),
    getBuffer: (input: { uri: ResourceUri }) => service.getBuffer(input.uri),
    retryFailedClears: async () => service.retryFailedClears(),
  };
  const store = new OpenFileStore({ clock });
  store.registerBinder({ createHandle: (descriptor) => new FakeFacetHandle(descriptor) });
  stores.push(store);
  const publish = (path: string, content: string, etag: string) =>
    cellFor({ uri: uriOf(path), source: 'disk' }).set(textContent(content, etag));
  const open = async (path: string): Promise<OpenFileEntry> => {
    const ref = hostFileRefFromNativePath(path);
    const lease = store.acquire(ref, BUFFER);
    store.acquire(ref, DISK);
    for (let i = 0; i < 50 && !lease.entry.handleFor(BUFFER); i += 1) await settle(5);
    await settle();
    return lease.entry;
  };
  return { store, clock, publish, open };
}

const uriOf = (path: string) => encodeResourceUri(hostFileRefFromNativePath(path));
const text = (entry: OpenFileEntry) => entry.handleFor(BUFFER)!.getText();
const backupOf = (path: string) => service.getBuffer(uriOf(path));

function lock(): void {
  // Like a second instance in the middle of a write: it holds the store's write lock.
  holder = new Database(databasePath, { timeout: 1_000 });
  holder.exec('BEGIN EXCLUSIVE');
}
function unlock(): void {
  holder?.exec('ROLLBACK');
  holder?.close();
  holder = undefined;
}
/** Ends this run of the app and starts the next one on the same store file. */
function restartService(): void {
  service.dispose();
  service = createEditorBufferService({ databasePath });
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'emdash-locked-store-'));
  databasePath = join(directory, 'editor-buffers.db');
  service = createEditorBufferService({ databasePath });
  toastInfo.mockClear();
});

afterEach(async () => {
  unlock();
  for (const store of stores.splice(0)) await store.dispose();
  service.dispose();
  await rm(directory, { recursive: true, force: true });
});

describe('a locked backup store', () => {
  it('does not bring back an old backup after a save made while the lookup was failing', async () => {
    const disk = new Map();
    await service.saveBuffer(uriOf('/repo/a.txt'), 'OLD_CRASH_BACKUP', 'e1');
    const app = startApp(disk);
    app.publish('/repo/a.txt', 'disk v1', 'e1');
    failNextLookup();
    const entry = await app.open('/repo/a.txt');
    expect(text(entry)).toBe('disk v1');

    entry.handleFor(BUFFER)!.setText('BRAND_NEW_SAVED');
    expect(await app.store.save(entry)).toEqual(ok(undefined));
    await settle();
    await app.clock.advanceBy(BACKUP_LOOKUP_RETRY_MS);
    await settle();
    await expect(backupOf('/repo/a.txt')).resolves.toBeNull();

    restartService();
    const next = startApp(disk);
    const reopened = await next.open('/repo/a.txt');
    expect(text(reopened)).toBe('BRAND_NEW_SAVED');
    expect(reopened.dirty).toBe(false);
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('keeps a refused backup write pending and writes it on the next flush (A)', async () => {
    const disk = new Map();
    const app = startApp(disk);
    app.publish('/repo/a.txt', 'original disk', 'e1');
    const entry = await app.open('/repo/a.txt');
    lock();
    entry.handleFor(BUFFER)!.setText('important unsaved work');
    await app.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
    await settle();
    unlock();

    await app.store.flushPendingBackups();
    await expect(backupOf('/repo/a.txt')).resolves.toEqual({
      content: 'important unsaved work',
      baseEtag: 'e1',
    });

    restartService();
    const reopened = await startApp(disk).open('/repo/a.txt');
    expect(text(reopened)).toBe('important unsaved work');
    expect(reopened.dirty).toBe(true);
  });

  it('writes an edit made while the lookup was failing once the store is free (B)', async () => {
    const disk = new Map();
    const app = startApp(disk);
    app.publish('/repo/a.txt', 'original disk', 'e1');
    failNextLookup();
    lock();
    const entry = await app.open('/repo/a.txt');
    entry.handleFor(BUFFER)!.setText('HELD_BACK_EDIT');
    unlock();

    await app.store.flushPendingBackups();
    await settle();
    await expect(backupOf('/repo/a.txt')).resolves.toEqual({
      content: 'HELD_BACK_EDIT',
      baseEtag: 'e1',
    });

    restartService();
    const reopened = await startApp(disk).open('/repo/a.txt');
    expect(text(reopened)).toBe('HELD_BACK_EDIT');
  });

  it('retries a refused write every delay while the store stays locked', async () => {
    const disk = new Map();
    const app = startApp(disk);
    app.publish('/repo/a.txt', 'original disk', 'e1');
    const entry = await app.open('/repo/a.txt');
    lock();
    entry.handleFor(BUFFER)!.setText('typed');
    await app.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
    await settle();
    await app.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
    await settle();
    unlock();

    await app.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
    await settle();
    await expect(backupOf('/repo/a.txt')).resolves.toEqual({ content: 'typed', baseEtag: 'e1' });
  });

  it('keeps renamed text as a backup when the rename happened while the lookup was failing', async () => {
    const disk = new Map();
    const app = startApp(disk);
    app.publish('/repo/a.txt', 'disk a', 'a1');
    app.publish('/repo/b.txt', 'disk b', 'b1');
    failNextLookup();
    const moved = await app.open('/repo/a.txt');
    await app.open('/repo/b.txt');
    moved.handleFor(BUFFER)!.setText('MOVED_UNSAVED_EDIT');

    await app.store.rekey(
      hostFileRefFromNativePath('/repo/a.txt'),
      hostFileRefFromNativePath('/repo/b.txt')
    );
    await settle();

    await expect(backupOf('/repo/b.txt')).resolves.toEqual({
      content: 'MOVED_UNSAVED_EDIT',
      baseEtag: 'a1',
    });
    await expect(backupOf('/repo/a.txt')).resolves.toBeNull();
  });
});

describe('renames and flushes against a locked store', () => {
  it('completes a rename of an unsaved file and backs it up at the new path later', async () => {
    const disk = new Map();
    const app = startApp(disk);
    app.publish('/repo/src.txt', 'src disk', 's1');
    const entry = await app.open('/repo/src.txt');
    entry.handleFor(BUFFER)!.setText('UNSAVED_RENAMED');
    await app.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
    await settle();
    lock();

    await expect(
      app.store.rekey(
        hostFileRefFromNativePath('/repo/src.txt'),
        hostFileRefFromNativePath('/repo/dst.txt')
      )
    ).resolves.toBeUndefined();
    app.publish('/repo/dst.txt', 'src disk', 's1');
    expect(app.store.peek(hostFileRefFromNativePath('/repo/dst.txt'))).toBe(entry);
    expect(app.store.peek(hostFileRefFromNativePath('/repo/src.txt'))).toBeUndefined();
    unlock();

    await app.store.flushPendingBackups();
    await expect(backupOf('/repo/dst.txt')).resolves.toEqual({
      content: 'UNSAVED_RENAMED',
      baseEtag: 's1',
    });
    await expect(backupOf('/repo/src.txt')).resolves.toBeNull();
  });

  it('runs one flush for two callers in the same tick, waiting on the lock once', async () => {
    const disk = new Map();
    const app = startApp(disk);
    const files = ['a', 'b', 'c', 'd', 'e'].map((name) => `/repo/${name}.txt`);
    for (const path of files) app.publish(path, 'disk', 'e1');
    const entries = [];
    for (const path of files) entries.push(await app.open(path));
    await service.saveBuffer(uriOf('/repo/gone.txt'), 'discarded');
    lock();
    await service.clearBuffer(uriOf('/repo/gone.txt')); // refused: a pending clear
    for (const entry of entries) entry.handleFor(BUFFER)!.setText('unsaved');
    writeAttempts = 0;

    const started = performance.now();
    await Promise.all([app.store.flushPendingBackups(), app.store.flushPendingBackups()]);
    const blocked = performance.now() - started;

    // The refused clear is retried first and stops the flush: at most one wait on the lock.
    expect(writeAttempts).toBeLessThanOrEqual(1);
    expect(blocked).toBeLessThan(300);
  });
});

describe('a rename onto an open file while the store is locked', () => {
  const src = hostFileRefFromNativePath('/repo/src.txt');
  const open = hostFileRefFromNativePath('/repo/open.txt');

  async function renameOntoOpenUnderLock() {
    const app = startApp(new Map());
    app.publish('/repo/src.txt', 'src disk', 's1');
    app.publish('/repo/open.txt', 'open disk', 'o1');
    const moved = await app.open('/repo/src.txt');
    const target = await app.open('/repo/open.txt');
    moved.handleFor(BUFFER)!.setText('OLD_MOVED_TEXT');
    lock();
    await expect(app.store.rekey(src, open)).resolves.toBeUndefined();
    return { app, target };
  }

  it('lets the moved text go and leaves nothing that a later flush writes', async () => {
    const { app } = await renameOntoOpenUnderLock();
    unlock();

    await app.store.flushPendingBackups();
    for (let i = 0; i < 4; i += 1) await app.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
    await settle();

    await expect(backupOf('/repo/open.txt')).resolves.toBeNull();
    await expect(backupOf('/repo/src.txt')).resolves.toBeNull();
  });

  it('never writes the moved text over the target saved afterwards', async () => {
    const { app, target } = await renameOntoOpenUnderLock();
    target.handleFor(BUFFER)!.setText('USER_NEW_SAVED');
    expect(await app.store.save(target)).toEqual(ok(undefined));
    unlock();

    await app.store.flushPendingBackups();
    await settle();

    await expect(backupOf('/repo/open.txt')).resolves.toBeNull();
  });
});

describe('a flush after an edit was undone while the store was locked', () => {
  it('still retries the refused clears', async () => {
    const app = startApp(new Map());
    app.publish('/repo/y.txt', 'disk_y', 'y1');
    const y = await app.open('/repo/y.txt');
    await service.saveBuffer(uriOf('/repo/x.txt'), 'OLD_DISCARDED');
    lock();
    await service.clearBuffer(uriOf('/repo/x.txt')); // refused: pending
    y.handleFor(BUFFER)!.setText('typed');
    y.handleFor(BUFFER)!.setText('disk_y'); // undone back to the disk text
    await settle();
    unlock();

    await app.store.flushPendingBackups();

    restartService();
    await expect(backupOf('/repo/x.txt')).resolves.toBeNull();
  });
});

describe('a clear refused by a locked store', () => {
  it('is retried at quit right after the lock is released', async () => {
    const uri = uriOf('/repo/a.txt');
    await service.saveBuffer(uri, 'discarded text', 'e1');
    lock();
    await service.clearBuffer(uri);
    unlock();

    expect(service.retryFailedClears()).toBe(true);
    restartService();
    await expect(service.getBuffer(uri)).resolves.toBeNull();
  });

  it('keeps a folder clear and a file clear for the same path apart', async () => {
    const child = uriOf('/repo/wt/a.txt');
    await service.saveBuffer(child, 'old task edit');
    lock();
    await service.clearBuffersUnder(uriOf('/repo/wt'));
    await service.clearBuffer(uriOf('/repo/wt'));
    unlock();

    expect(service.retryFailedClears()).toBe(true);
    restartService();
    await expect(service.getBuffer(child)).resolves.toBeNull();
  });
});
