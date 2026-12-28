import { encodeResourceUri } from '@emdash/core/primitives/path/api';
import type { ContentUnavailableCode, FileContentModel } from '@emdash/core/runtimes/files/api';
import { err, ok } from '@emdash/shared';
import { createManualClock, deferred, waitFor } from '@emdash/shared/testing';
import { defineContract, WireError } from '@emdash/wire/rpc';
import { expose, snapshot } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { filesWireContract, type FilesContentKey } from '@core/features/files/api';
import { hostFileRefFromNativePath, portablePath } from '@core/primitives/desktop-runtime/api';
import { HEAD_REF, type GitRef } from '@core/primitives/git/api';
import type { FacetHandle, FacetHandleBinder } from './facet-handle';
import {
  BACKUP_LOOKUP_RETRY_MS,
  BUFFER_AUTOSAVE_DEBOUNCE_MS,
  FIRST_LOAD_DEADLINE_MS,
  flushBackupsWhenWindowLeaves,
  MAX_BUFFER_BACKUP_CHARS,
  OPEN_FILE_LINGER_MS,
  OpenFileStore,
  type OpenFileEntry,
} from './open-file-store';
import { createContentCells, FakeFacetHandle, textContent } from './testing/fakes';

const wireClient = vi.hoisted(() => ({ current: undefined as unknown }));
const toastInfo = vi.hoisted(() => vi.fn());
const editorClient = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => wireClient.current,
}));

vi.mock('@emdash/ui/react/primitives', () => ({ toast: { info: toastInfo } }));

vi.mock('@core/features/editor/api/browser/client', () => ({
  getEditorClient: async () => editorClient.current,
}));

const BUFFER = { kind: 'buffer' } as const;
const DISK = { kind: 'disk' } as const;

// ---------------------------------------------------------------------------
// Test harness: fakes the files domain over an in-process test wire (the
// files-store.test.ts pattern) and records provider lease acquire/release.
// ---------------------------------------------------------------------------

function unavailableContent(code: ContentUnavailableCode): FileContentModel {
  return { kind: 'unavailable', path: portablePath('file.ts'), code };
}

function setup() {
  const clock = createManualClock();
  const cellFor = createContentCells();
  const resolves: FilesContentKey[] = [];
  const leases = { acquired: 0, released: 0 };
  let etagSeq = 0;
  const beforeWrite = vi.fn(async () => {});
  const readAfterWrite = vi.fn((written: FileContentModel) => written);
  const beforeClear = vi.fn(async () => {});
  const beforeSaveBuffer = vi.fn(async () => {});

  const provider = expose(
    filesWireContract.content,
    {
      content: (key) => {
        resolves.push(key);
        return cellFor(key);
      },
    },
    {
      lingerMs: 0,
      mutations: {
        write: async (context) => {
          await beforeWrite();
          const contentCell = cellFor(context.key);
          const current = snapshot(contentCell).value;
          const currentEtag = current?.kind === 'text' ? current.etag : undefined;
          const precondition = context.input.precondition;
          if (precondition.kind === 'etag' && precondition.etag !== currentEtag) {
            return err({
              type: 'etag-mismatch' as const,
              path: 'file.ts',
              expected: precondition.etag,
              actual: currentEtag ?? '',
            });
          }
          etagSeq += 1;
          const revision = contentCell.update(
            () => readAfterWrite(textContent(context.input.content, `write-${etagSeq}`)),
            { mutationIds: [context.mutationId] }
          );
          await context.observed('content', revision);
          return ok(undefined);
        },
      },
    }
  );

  const countedProvider: typeof provider = {
    ...provider,
    acquireState(key, name) {
      const lease = provider.acquireState(key, name);
      leases.acquired += 1;
      return {
        ready: () => lease.ready(),
        release: async () => {
          leases.released += 1;
          await lease.release();
        },
      };
    },
  };

  const testContract = defineContract({ content: filesWireContract.content });
  const wire = createTestWire(testContract, { content: countedProvider });
  wireClient.current = wire.client;

  type Backup = { content: string; baseEtag?: string };
  const saveBufferCalls: Array<{ uri: string; content: string; baseEtag?: string }> = [];
  const clearBufferCalls: string[] = [];
  /** The editor domain's crash-recovery rows, keyed by ResourceUri. */
  const backups = new Map<string, Backup>();
  const beforeGetBuffer = vi.fn<() => Promise<void> | void>();
  editorClient.current = {
    saveBuffer: async (input: { uri: string; content: string; baseEtag?: string }) => {
      saveBufferCalls.push(input);
      await beforeSaveBuffer();
      backups.set(input.uri, { content: input.content, baseEtag: input.baseEtag });
    },
    clearBuffer: async (input: { uri: string }) => {
      clearBufferCalls.push(input.uri);
      backups.delete(input.uri);
      await beforeClear();
    },
    retryFailedClears: async () => true,
    getBuffer: async (input: { uri: string }) => {
      // The main process answers from the row as it was when the lookup arrived.
      const row = backups.get(input.uri) ?? null;
      await beforeGetBuffer();
      return row;
    },
  };

  const createdHandles: FakeFacetHandle[] = [];
  const binder: FacetHandleBinder = {
    createHandle: (descriptor) => {
      const handle = new FakeFacetHandle(descriptor);
      createdHandles.push(handle);
      return handle;
    },
  };

  const store = new OpenFileStore({ clock });
  store.registerBinder(binder);

  const diskKey = (path: string): FilesContentKey => ({
    uri: encodeResourceUri(hostFileRefFromNativePath(path)),
    source: 'disk',
  });
  const gitKey = (path: string, ref: GitRef): FilesContentKey => ({
    uri: encodeResourceUri(hostFileRefFromNativePath(path)),
    source: { ref },
  });
  const publish = (key: FilesContentKey, value: FileContentModel) => {
    cellFor(key).set(value);
  };
  const diskContent = (key: FilesContentKey) => snapshot(cellFor(key)).value;

  return {
    store,
    beforeWrite,
    readAfterWrite,
    beforeClear,
    beforeSaveBuffer,
    clock,
    resolves,
    leases,
    createdHandles,
    saveBufferCalls,
    clearBufferCalls,
    backups,
    beforeGetBuffer,
    diskKey,
    gitKey,
    publish,
    diskContent,
  };
}

type Harness = ReturnType<typeof setup>;

let harness: Harness | null = null;

function start(): Harness {
  harness = setup();
  return harness;
}

afterEach(async () => {
  await harness?.store.dispose();
  harness = null;
  wireClient.current = undefined;
  editorClient.current = undefined;
  toastInfo.mockClear();
});

/** Acquire buffer+disk facets and drive the entry to ready with `content`. */
async function openReady(h: Harness, path: string, content: string, etag = 'e1') {
  const ref = hostFileRefFromNativePath(path);
  const bufferLease = h.store.acquire(ref, BUFFER);
  const diskLease = h.store.acquire(ref, DISK);
  h.publish(h.diskKey(path), textContent(content, etag));
  await waitFor(() => bufferLease.entry.status.kind === 'ready');
  await waitFor(
    () =>
      bufferLease.entry.handleFor(BUFFER) !== undefined &&
      bufferLease.entry.handleFor(DISK) !== undefined
  );
  return { ref, entry: bufferLease.entry, bufferLease, diskLease };
}

function bufferHandle(entry: { handleFor(facet: typeof BUFFER): FacetHandle | undefined }) {
  const handle = entry.handleFor(BUFFER);
  if (!handle) throw new Error('buffer handle missing');
  return handle as FakeFacetHandle;
}

describe('OpenFileStore', () => {
  describe('loading and facets', () => {
    it('loads disk content through the files domain and seeds the buffer from the disk facet', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/src/index.ts', 'body');

      const buffer = bufferHandle(entry);
      const disk = entry.handleFor(DISK) as FakeFacetHandle;
      expect(buffer.getText()).toBe('body');
      expect(buffer.descriptor.readonly).toBe(false);
      expect(buffer.descriptor.uri).toBe(entry.uri);
      expect(disk.getText()).toBe('body');
      expect(disk.descriptor.readonly).toBe(true);

      expect(h.resolves).toEqual([h.diskKey('/repo/src/index.ts')]);
      expect(entry.dirty).toBe(false);
      expect(entry.conflicted).toBe(false);
      expect(entry.saving).toBe(false);
    });

    it('honors filesystem read-only state', async () => {
      const h = start();
      const ref = hostFileRefFromNativePath('/repo/linked/file.ts');
      const bufferLease = h.store.acquire(ref, BUFFER);
      const diskLease = h.store.acquire(ref, DISK);
      h.publish(h.diskKey('/repo/linked/file.ts'), {
        ...textContent('external', 'e1'),
        readonly: true,
      });

      await waitFor(() => bufferLease.entry.handleFor(BUFFER) !== undefined);
      expect(bufferLease.entry.status).toEqual({ kind: 'ready' });
      expect(bufferLease.entry.readOnly).toBe(true);
      expect(bufferHandle(bufferLease.entry).getText()).toBe('external');
      expect(bufferHandle(bufferLease.entry).descriptor.readonly).toBe(true);
      expect(await h.store.save(bufferLease.entry)).toEqual(err({ type: 'readonly' }));

      bufferLease.release();
      diskLease.release();
    });

    it('updates existing handles when filesystem permissions change without losing edits', async () => {
      const h = start();
      const filePath = '/repo/permissions.ts';
      const { entry } = await openReady(h, filePath, 'disk');
      const buffer = bufferHandle(entry);
      buffer.setText('unsaved');
      h.publish(h.diskKey(filePath), { ...textContent('disk', 'e1'), readonly: true });
      await waitFor(() => entry.readOnly);
      expect(buffer.readOnly).toBe(true);
      expect(entry.handleFor(BUFFER)).toBe(buffer);
      expect(buffer.getText()).toBe('unsaved');
      expect(await h.store.save(entry)).toEqual(err({ type: 'readonly' }));

      h.publish(h.diskKey(filePath), textContent('disk', 'e1'));
      await waitFor(() => !entry.readOnly);
      expect(buffer.readOnly).toBe(false);
      expect((entry.handleFor(DISK) as FakeFacetHandle).readOnly).toBe(true);
      expect(await h.store.save(entry)).toEqual(ok(undefined));
    });

    it('shares one entry and one in-flight load across spellings of the same ResourceKey', async () => {
      const h = start();
      const nfc = hostFileRefFromNativePath('/repo/caf\u00e9.ts');
      const nfd = hostFileRefFromNativePath('/repo/cafe\u0301.ts');

      const leaseA = h.store.acquire(nfc, BUFFER);
      const leaseB = h.store.acquire(nfd, BUFFER);
      expect(leaseB.entry).toBe(leaseA.entry);
      expect(h.store.peek(nfd)).toBe(leaseA.entry);

      h.publish(h.diskKey('/repo/caf\u00e9.ts'), textContent('shared', 'e1'));
      await waitFor(() => leaseA.entry.status.kind === 'ready');

      // One entry means one wire subscription under the first-seen spelling.
      expect(h.resolves).toHaveLength(1);
      expect(h.resolves[0]?.uri).toBe(encodeResourceUri(nfc));
    });

    it('shares one Windows buffer across path casing variants', async () => {
      const h = start();
      const displayRef = hostFileRefFromNativePath('C:\\Repo\\File.ts');
      const variantRef = hostFileRefFromNativePath('c:\\repo\\file.ts');

      const first = h.store.acquire(displayRef, BUFFER);
      const second = h.store.acquire(variantRef, BUFFER);

      expect(second.entry).toBe(first.entry);
      expect(h.store.peek(variantRef)).toBe(first.entry);
      h.publish(h.diskKey('C:\\Repo\\File.ts'), textContent('shared', 'e1'));
      await waitFor(() => first.entry.status.kind === 'ready');
      expect(h.resolves).toHaveLength(1);
      expect(h.resolves[0]?.uri).toBe(encodeResourceUri(displayRef));
    });

    it('holds git snapshot facets per ref alongside each other', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const ref = hostFileRefFromNativePath(path);
      const commitRef: GitRef = { kind: 'commit', sha: 'abc123' };

      const headLease = h.store.acquire(ref, { kind: 'git', ref: HEAD_REF });
      const commitLease = h.store.acquire(ref, { kind: 'git', ref: commitRef });
      expect(commitLease.entry).toBe(headLease.entry);
      const entry = headLease.entry;

      h.publish(h.gitKey(path, HEAD_REF), { ...textContent('head text', 'git:1'), readonly: true });
      await waitFor(() => entry.gitStatus(HEAD_REF)?.kind === 'ready');
      expect(entry.gitStatus(commitRef)?.kind).toBe('loading');
      expect(entry.status.kind).toBe('loading');

      h.publish(h.gitKey(path, commitRef), {
        ...textContent('commit text', 'git:2'),
        readonly: true,
      });
      await waitFor(() => entry.gitStatus(commitRef)?.kind === 'ready');
      await waitFor(() => entry.status.kind === 'ready');

      await waitFor(
        () =>
          entry.handleFor({ kind: 'git', ref: HEAD_REF }) !== undefined &&
          entry.handleFor({ kind: 'git', ref: commitRef }) !== undefined
      );
      const headHandle = entry.handleFor({ kind: 'git', ref: HEAD_REF }) as FakeFacetHandle;
      const commitHandle = entry.handleFor({ kind: 'git', ref: commitRef }) as FakeFacetHandle;
      expect(headHandle.getText()).toBe('head text');
      expect(headHandle.descriptor.readonly).toBe(true);
      expect(commitHandle.getText()).toBe('commit text');
      expect(headHandle).not.toBe(commitHandle);

      const sources = h.resolves.map((key) => key.source);
      expect(sources).toContainEqual({ ref: HEAD_REF });
      expect(sources).toContainEqual({ ref: commitRef });
    });
  });

  describe('error classification', () => {
    it.each([['not-found' as const], ['no-permissions' as const], ['unavailable' as const]])(
      'classifies a first-load %s as error',
      async (code) => {
        const h = start();
        const ref = hostFileRefFromNativePath('/repo/missing.ts');
        const lease = h.store.acquire(ref, BUFFER);
        h.publish(h.diskKey('/repo/missing.ts'), unavailableContent(code));
        await waitFor(() => lease.entry.status.kind === 'error');
        expect(lease.entry.status).toEqual({ kind: 'error', code });
      }
    );

    it('classifies binary and too-large content as errors', async () => {
      const h = start();
      const ref = hostFileRefFromNativePath('/repo/blob.bin');
      const lease = h.store.acquire(ref, BUFFER);
      h.publish(h.diskKey('/repo/blob.bin'), {
        kind: 'binary',
        path: portablePath('blob.bin'),
        etag: 'e1',
        byteSize: 10,
        readonly: false,
      });
      await waitFor(() => lease.entry.status.kind === 'error');
      expect(lease.entry.status).toEqual({ kind: 'error', code: 'binary' });

      const ref2 = hostFileRefFromNativePath('/repo/huge.txt');
      const lease2 = h.store.acquire(ref2, BUFFER);
      h.publish(h.diskKey('/repo/huge.txt'), {
        kind: 'too-large',
        path: portablePath('huge.txt'),
        byteSize: 999,
        limit: 100,
      });
      await waitFor(() => lease2.entry.status.kind === 'error');
      expect(lease2.entry.status).toEqual({ kind: 'error', code: 'too-large' });
    });

    it('recovers a never-existed file to ready when it is created while interest is held', async () => {
      const h = start();
      const path = '/repo/docs/spec-to-be-written.md';
      const ref = hostFileRefFromNativePath(path);
      const bufferLease = h.store.acquire(ref, BUFFER);
      const diskLease = h.store.acquire(ref, DISK);

      h.publish(h.diskKey(path), unavailableContent('not-found'));
      await waitFor(() => bufferLease.entry.status.kind === 'error');
      expect(bufferLease.entry.status).toEqual({ kind: 'error', code: 'not-found' });

      // A chat link to a file the agent is about to write: when the file is
      // created, the live watch pushes content and the not-found placeholder
      // auto-recovers without any user action.
      h.publish(h.diskKey(path), textContent('# Spec', 'e1'));
      await waitFor(() => bufferLease.entry.status.kind === 'ready');
      await waitFor(() => bufferLease.entry.handleFor(BUFFER) !== undefined);
      expect(bufferHandle(bufferLease.entry).getText()).toBe('# Spec');

      bufferLease.release();
      diskLease.release();
    });

    it('hits the first-load deadline as error(unavailable) and recovers on late content', async () => {
      const h = start();
      const ref = hostFileRefFromNativePath('/repo/slow.ts');
      const lease = h.store.acquire(ref, BUFFER);
      expect(lease.entry.status.kind).toBe('loading');

      await h.clock.advanceBy(FIRST_LOAD_DEADLINE_MS - 1);
      expect(lease.entry.status.kind).toBe('loading');
      await h.clock.advanceBy(1);
      expect(lease.entry.status).toEqual({ kind: 'error', code: 'unavailable' });

      // The watch stays alive while interest is held: late content auto-recovers.
      h.publish(h.diskKey('/repo/slow.ts'), textContent('late', 'e1'));
      await waitFor(() => lease.entry.status.kind === 'ready');
    });

    it('re-attempts the load with a fresh deadline when an errored entry is re-acquired', async () => {
      const h = start();
      const ref = hostFileRefFromNativePath('/repo/slow.ts');
      const lease = h.store.acquire(ref, BUFFER);
      await h.clock.advanceBy(FIRST_LOAD_DEADLINE_MS);
      expect(lease.entry.status).toEqual({ kind: 'error', code: 'unavailable' });

      const retryLease = h.store.acquire(ref, BUFFER);
      expect(retryLease.entry).toBe(lease.entry);
      expect(retryLease.entry.status.kind).toBe('loading');

      await h.clock.advanceBy(FIRST_LOAD_DEADLINE_MS);
      expect(retryLease.entry.status).toEqual({ kind: 'error', code: 'unavailable' });

      h.publish(h.diskKey('/repo/slow.ts'), textContent('finally', 'e1'));
      await waitFor(() => retryLease.entry.status.kind === 'ready');
    });

    it('never caches failed loads: errored entries drop on last release and re-acquire re-attempts', async () => {
      const h = start();
      const ref = hostFileRefFromNativePath('/repo/broken.ts');
      const lease = h.store.acquire(ref, BUFFER);
      h.publish(h.diskKey('/repo/broken.ts'), unavailableContent('unavailable'));
      await waitFor(() => lease.entry.status.kind === 'error');

      // Error entries do not linger: the drop happens on release, not 15 s later.
      lease.release();
      expect(h.store.peek(ref)).toBeUndefined();
      await waitFor(() => h.leases.released === h.leases.acquired);

      const retry = h.store.acquire(ref, BUFFER);
      expect(retry.entry.status.kind).toBe('loading');
      await waitFor(() => h.resolves.length === 2);

      h.publish(h.diskKey('/repo/broken.ts'), textContent('fixed', 'e1'));
      await waitFor(() => retry.entry.status.kind === 'ready');
    });
  });

  describe('watcher-driven transitions', () => {
    it('orphans a ready entry on delete and auto-recovers when content reappears', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');

      h.publish(h.diskKey(path), unavailableContent('not-found'));
      await waitFor(() => entry.status.kind === 'orphaned');
      // Buffer text survives orphaning.
      expect(bufferHandle(entry).getText()).toBe('one');

      h.publish(h.diskKey(path), textContent('two', 'e2'));
      await waitFor(() => entry.status.kind === 'ready');
      expect(bufferHandle(entry).getText()).toBe('two');
      expect(entry.dirty).toBe(false);
    });

    it('follows disk updates on a clean buffer and flags conflict on a dirty one', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');

      h.publish(h.diskKey(path), textContent('two', 'e2'));
      await waitFor(() => bufferHandle(entry).getText() === 'two');
      expect(entry.dirty).toBe(false);
      expect(entry.conflicted).toBe(false);

      bufferHandle(entry).setText('two edited');
      await waitFor(() => entry.dirty);
      h.publish(h.diskKey(path), textContent('three', 'e3'));
      await waitFor(() => entry.conflicted);
      // The dirty buffer is preserved, not clobbered by the external change.
      expect(bufferHandle(entry).getText()).toBe('two edited');
      expect(entry.dirty).toBe(true);
    });
  });

  describe('save and conflict policy', () => {
    it('saves through the etag precondition and clears the crash-recovery buffer', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');

      bufferHandle(entry).setText('one edited');
      await waitFor(() => entry.dirty);

      const didSave = vi.fn();
      const unsubscribe = h.store.onDidSave(didSave);
      const result = await h.store.save(entry);
      expect(didSave).toHaveBeenCalledTimes(1);
      unsubscribe();
      expect(result).toEqual(ok(undefined));
      expect(entry.dirty).toBe(false);
      expect(entry.conflicted).toBe(false);
      expect(entry.saving).toBe(false);

      const disk = h.diskContent(h.diskKey(path));
      expect(disk?.kind === 'text' && disk.content).toBe('one edited');
      expect(h.clearBufferCalls).toEqual([entry.uri]);
    });

    it('reports a write too large for one Wire frame as too-large and stays dirty', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/src/index.ts', 'one');
      bufferHandle(entry).setText('a very large edit');
      await waitFor(() => entry.dirty);
      h.beforeWrite.mockImplementationOnce(() => {
        throw new WireError('TOO_LARGE', "Wire call 'files.content.write' is too large to send");
      });
      expect(await h.store.save(entry)).toEqual(
        err({ type: 'too-large', message: 'This file is too large to transfer in one piece.' })
      );
      expect(entry.dirty).toBe(true);
      expect(entry.saving).toBe(false);
      expect(h.clearBufferCalls).toEqual([]);
    });

    it.each(['newer unsaved', 'one'])(
      'publishes the saved snapshot and preserves edits during the write: %s',
      async (newerText) => {
        const h = start();
        const { ref, entry } = await openReady(h, '/repo/src/index.ts', 'one');
        bufferHandle(entry).setText('saved');
        const pending = deferred<void>();
        h.beforeWrite.mockImplementationOnce(() => pending.promise);
        const listener = vi.fn();
        h.store.onDidSave(listener);
        const saving = h.store.save(entry);
        await waitFor(() => h.beforeWrite.mock.calls.length === 1);
        bufferHandle(entry).setText(newerText);
        pending.resolve();
        expect(await saving).toEqual(ok(undefined));
        expect(listener).toHaveBeenCalledWith({ ref, text: 'saved' });
        expect(entry.conflicted).toBe(false);
        expect(bufferHandle(entry).getText()).toBe(newerText);
        expect(entry.dirty).toBe(true);
        await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
        await waitFor(() => h.backups.get(entry.uri)?.content === newerText);
        expect(await h.store.save(entry)).toEqual(ok(undefined));
        expect(entry.dirty).toBe(false);
      }
    );

    it.each(['B', 'C'])(
      'follows the intervening disk version when the current buffer is %s',
      async (current) => {
        const h = start();
        const path = '/repo/file.ts';
        const { entry, ref } = await openReady(h, path, 'A');
        const didSave = vi.fn();
        h.store.onDidSave(didSave);
        bufferHandle(entry).setText('B');
        await h.store.flushPendingBackups();
        h.readAfterWrite.mockImplementationOnce(() => {
          bufferHandle(entry).setText(current);
          return textContent('C', 'external');
        });

        expect(await h.store.save(entry)).toEqual(ok(undefined));
        expect(didSave).toHaveBeenCalledWith({ ref, text: 'B' });
        expect(entry.handleFor(DISK)?.getText()).toBe('C');
        expect(bufferHandle(entry).getText()).toBe('C');
        expect(entry).toMatchObject({ dirty: false, conflicted: false, saving: false });
        await waitFor(() => !h.backups.has(entry.uri));

        bufferHandle(entry).setText('C+D');
        expect(await h.store.save(entry)).toEqual(ok(undefined));
        expect(h.diskContent(h.diskKey(path))).toMatchObject({ content: 'C+D' });
      }
    );

    it.each([textContent('C', 'external'), textContent('A', 'e1')])(
      'protects continued typing across Save and recovery when disk becomes $content',
      async (incoming) => {
        const h = start();
        const path = '/repo/file.ts';
        const { entry, ref } = await openReady(h, path, 'A');
        const didSave = vi.fn();
        h.store.onDidSave(didSave);
        bufferHandle(entry).setText('B');
        const pending = deferred<void>();
        h.beforeWrite.mockImplementationOnce(() => pending.promise);
        h.readAfterWrite.mockReturnValueOnce(incoming);
        const saving = h.store.save(entry);
        bufferHandle(entry).setText('B+D');
        await h.store.flushPendingBackups();
        expect(h.backups.get(entry.uri)).toEqual({ content: 'B+D', baseEtag: 'e1' });
        pending.resolve();
        expect(await saving).toEqual(ok(undefined));
        expect(didSave).toHaveBeenCalledWith({ ref, text: 'B' });
        expect(entry.handleFor(DISK)?.getText()).toBe(incoming.content);
        expect(bufferHandle(entry).getText()).toBe('B+D');
        expect(entry).toMatchObject({ dirty: true, conflicted: true, saving: false });

        h.publish(h.diskKey(path), { ...incoming });
        await h.store.flushPendingBackups();
        expect(await h.store.save(entry)).toEqual(err({ type: 'conflict' }));
        expect(await h.store.saveAllDirty()).toBe(false);
        expect(h.beforeWrite).toHaveBeenCalledTimes(1);
        expect(h.diskContent(h.diskKey(path))).toEqual(incoming);
        expect(didSave).toHaveBeenCalledTimes(1);
        const row = h.backups.get(entry.uri);
        expect(row?.content).toBe('B+D');
        expect(row?.baseEtag).not.toBe(incoming.etag);
        await h.store.dispose();

        const next = start();
        next.backups.set(entry.uri, row!);
        const reopened = await openReady(next, path, incoming.content, incoming.etag);
        await waitFor(() => bufferHandle(reopened.entry).getText() === 'B+D');
        await next.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
        await waitFor(() => next.saveBufferCalls.length === 1);
        expect(next.backups.get(entry.uri)).toEqual(row);
        expect(reopened.entry.conflicted).toBe(true);
        expect(await next.store.save(reopened.entry)).toEqual(err({ type: 'conflict' }));
        expect(next.beforeWrite).not.toHaveBeenCalled();
        expect(next.diskContent(next.diskKey(path))).toEqual(incoming);
        next.store.reloadFromDisk(reopened.entry);
        expect(bufferHandle(reopened.entry).getText()).toBe(incoming.content);
        await waitFor(() => !next.backups.has(entry.uri));
      }
    );

    it.each([textContent('A', 'e1'), textContent('B', 'new'), textContent('C', 'other')])(
      'follows a file recreated as $content after a successful save observed deletion',
      async (incoming) => {
        const h = start();
        const path = '/repo/file.ts';
        const { entry, ref } = await openReady(h, path, 'A');
        const didSave = vi.fn();
        h.store.onDidSave(didSave);
        bufferHandle(entry).setText('B');
        await h.store.flushPendingBackups();
        h.readAfterWrite.mockReturnValueOnce(unavailableContent('not-found'));
        expect(await h.store.save(entry)).toEqual(ok(undefined));
        expect(didSave).toHaveBeenCalledExactlyOnceWith({ ref, text: 'B' });
        expect(entry.status.kind).toBe('orphaned');
        expect(bufferHandle(entry).getText()).toBe('B');
        expect(entry.dirty).toBe(false);
        await waitFor(() => !h.backups.has(entry.uri));
        expect(await h.store.save(entry)).toEqual(err({ type: 'no-etag' }));
        expect(h.beforeWrite).toHaveBeenCalledTimes(1);

        h.publish(h.diskKey(path), incoming);
        await waitFor(() => entry.status.kind === 'ready');
        expect(bufferHandle(entry).getText()).toBe(incoming.content);
        expect(entry.conflicted).toBe(false);
        bufferHandle(entry).setText(incoming.content + '+D');
        expect(await h.store.save(entry)).toEqual(ok(undefined));
        expect(h.diskContent(h.diskKey(path))).toMatchObject({ content: incoming.content + '+D' });
      }
    );

    it.each([
      { edit: 'B+D', restored: 'A', conflict: true },
      { edit: 'B+D', restored: 'B', conflict: false },
      { edit: 'A', restored: 'C', conflict: true },
      { edit: 'A', restored: 'A', conflict: false },
    ])(
      'protects $edit typed during Save when the file disappears and returns as $restored',
      async ({ edit, restored, conflict }) => {
        const h = start();
        const path = '/repo/file.ts';
        const { entry } = await openReady(h, path, 'A');
        bufferHandle(entry).setText('B');
        h.readAfterWrite.mockReturnValueOnce(unavailableContent('not-found'));
        const saving = h.store.save(entry);
        bufferHandle(entry).setText(edit);
        expect(await saving).toEqual(ok(undefined));
        expect(entry.status.kind).toBe('orphaned');
        expect(entry.dirty).toBe(true);
        expect(await h.store.save(entry)).toEqual(err({ type: 'no-etag' }));
        expect(h.beforeWrite).toHaveBeenCalledTimes(1);
        await h.store.flushPendingBackups();
        expect(h.backups.get(entry.uri)).toEqual({ content: edit, baseEtag: '' });

        const incoming = textContent(restored, restored === 'A' ? 'e1' : 'new');
        h.publish(h.diskKey(path), incoming);
        await waitFor(() => entry.status.kind === 'ready');
        expect(bufferHandle(entry).getText()).toBe(edit);
        expect(entry.dirty).toBe(edit !== restored);
        expect(entry.conflicted).toBe(conflict);
        if (conflict) {
          expect(await h.store.saveAllDirty()).toBe(false);
          expect(h.beforeWrite).toHaveBeenCalledTimes(1);
          expect(h.diskContent(h.diskKey(path))).toEqual(incoming);
        } else if (edit !== restored) {
          await h.store.flushPendingBackups();
          expect(h.backups.get(entry.uri)?.baseEtag).toBe(incoming.etag);
          expect(await h.store.save(entry)).toEqual(ok(undefined));
          expect(h.diskContent(h.diskKey(path))).toMatchObject({ content: edit });
        } else {
          await waitFor(() => !h.backups.has(entry.uri));
        }
      }
    );

    it('restores recovery text when an edit arrives during recovery cleanup', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/src/index.ts', 'one');
      bufferHandle(entry).setText('saved');
      const pending = deferred<void>();
      h.beforeClear.mockImplementationOnce(() => pending.promise);
      const saving = h.store.save(entry);
      await waitFor(() => h.beforeClear.mock.calls.length === 1);
      bufferHandle(entry).setText('newer');
      pending.resolve();
      expect(await saving).toEqual(ok(undefined));
      expect(entry.dirty).toBe(true);
      // The newer edit keeps the buffer dirty and its own debounce backs it up.
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.get(entry.uri)?.content === 'newer');
      expect(h.backups.get(entry.uri)?.baseEtag).toBe('write-1');
    });

    it('isolates synchronous and asynchronous observer failures after a successful write', async () => {
      const h = start();
      const { ref, entry } = await openReady(h, '/repo/src/index.ts', 'one');
      bufferHandle(entry).setText('saved');
      h.store.onDidSave(() => {
        throw new Error('observer failed');
      });
      h.store.onDidSave(async () => {
        throw new Error('async observer failed');
      });
      const listener = vi.fn();
      h.store.onDidSave(listener);
      expect(await h.store.save(entry)).toEqual(ok(undefined));
      expect(listener).toHaveBeenCalledWith({ ref, text: 'saved' });
      expect(entry.saving).toBe(false);
      expect(entry.dirty).toBe(false);
    });

    it('flags conflict on a stale etag and resolves it by overwrite', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');

      bufferHandle(entry).setText('mine');
      await waitFor(() => entry.dirty);
      // The file changes after submission, before the host checks the precondition.
      h.beforeWrite.mockImplementationOnce(async () => {
        h.publish(h.diskKey(path), textContent('theirs', 'e2'));
      });

      const didSave = vi.fn();
      h.store.onDidSave(didSave);
      const rejected = await h.store.save(entry);
      expect(didSave).not.toHaveBeenCalled();
      expect(rejected).toEqual(err({ type: 'conflict' }));
      expect(entry.conflicted).toBe(true);
      expect(entry.dirty).toBe(true);

      const overwritten = await h.store.save(entry, { overwrite: true });
      expect(overwritten).toEqual(ok(undefined));
      expect(didSave).toHaveBeenCalledTimes(1);
      expect(entry.dirty).toBe(false);
      expect(entry.conflicted).toBe(false);
      const disk = h.diskContent(h.diskKey(path));
      expect(disk?.kind === 'text' && disk.content).toBe('mine');
    });

    it('a second save during an in-flight save does not conflict', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');
      bufferHandle(entry).setText('two');
      const pending = deferred<void>();
      h.beforeWrite.mockImplementationOnce(() => pending.promise);

      const first = h.store.save(entry);
      await waitFor(() => h.beforeWrite.mock.calls.length === 1);
      const second = h.store.save(entry);
      pending.resolve();

      expect(await first).toEqual(ok(undefined));
      expect(await second).toEqual(ok(undefined));
      expect(entry.conflicted).toBe(false);
      // The first write covered everything, so nothing was left for the second to write.
      expect(h.beforeWrite).toHaveBeenCalledTimes(1);

      bufferHandle(entry).setText('three');
      expect(await h.store.save(entry)).toEqual(ok(undefined));
    });

    it('a save waiting for another writes the edits made meanwhile, once', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');
      bufferHandle(entry).setText('two');
      const pending = deferred<void>();
      h.beforeWrite.mockImplementationOnce(() => pending.promise);

      const first = h.store.save(entry);
      await waitFor(() => h.beforeWrite.mock.calls.length === 1);
      bufferHandle(entry).setText('three');
      const waiting = [h.store.save(entry), h.store.save(entry)];
      pending.resolve();

      expect(await Promise.all([first, ...waiting])).toEqual([
        ok(undefined),
        ok(undefined),
        ok(undefined),
      ]);
      expect(h.beforeWrite).toHaveBeenCalledTimes(2);
      expect(entry.dirty).toBe(false);
      expect(entry.conflicted).toBe(false);
      const disk = h.diskContent(h.diskKey(path));
      expect(disk?.kind === 'text' && disk.content).toBe('three');
    });

    it('a save waiting for one that fails still writes', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/src/index.ts', 'one');
      bufferHandle(entry).setText('two');
      const pending = deferred<void>();
      h.beforeWrite.mockImplementationOnce(async () => {
        await pending.promise;
        throw new Error('connection lost');
      });

      const first = h.store.save(entry);
      await waitFor(() => h.beforeWrite.mock.calls.length === 1);
      const second = h.store.save(entry);
      pending.resolve();

      await expect(first).rejects.toThrow();
      expect(await second).toEqual(ok(undefined));
      expect(entry.dirty).toBe(false);
    });

    it('clears conflict when an unreadable file returns unchanged', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');
      bufferHandle(entry).setText('mine');

      h.publish(h.diskKey(path), unavailableContent('unavailable'));
      await waitFor(() => entry.status.kind === 'error');
      expect(entry.conflicted).toBe(true);

      h.publish(h.diskKey(path), textContent('one', 'e1'));
      await waitFor(() => entry.status.kind === 'ready');
      expect(entry.conflicted).toBe(false);
      expect(entry.dirty).toBe(true);
      expect(await h.store.save(entry)).toEqual(ok(undefined));
    });

    it('keeps the conflict when an unreadable file returns changed', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');
      bufferHandle(entry).setText('mine');

      h.publish(h.diskKey(path), unavailableContent('unavailable'));
      await waitFor(() => entry.status.kind === 'error');
      h.publish(h.diskKey(path), textContent('theirs', 'e2'));
      await waitFor(() => entry.status.kind === 'ready');

      expect(entry.conflicted).toBe(true);
      expect(await h.store.save(entry)).toEqual(err({ type: 'conflict' }));
    });

    it('resolves a conflict by reloading from disk and discarding the buffer', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');

      bufferHandle(entry).setText('mine');
      await waitFor(() => entry.dirty);
      h.publish(h.diskKey(path), textContent('theirs', 'e2'));
      await waitFor(() => entry.conflicted);

      h.store.reloadFromDisk(entry);
      expect(bufferHandle(entry).getText()).toBe('theirs');
      expect(entry.dirty).toBe(false);
      expect(entry.conflicted).toBe(false);
      await waitFor(() => h.clearBufferCalls.includes(entry.uri));

      // A save right after the reload uses the fresh etag.
      bufferHandle(entry).setText('theirs edited');
      await waitFor(() => entry.dirty);
      expect(await h.store.save(entry)).toEqual(ok(undefined));
    });
  });

  describe('crash-recovery autosave', () => {
    it('persists dirty text after the debounce and clears it on save', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');

      bufferHandle(entry).setText('one edited');
      await waitFor(() => entry.dirty);
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS - 1);
      expect(h.saveBufferCalls).toHaveLength(0);
      await h.clock.advanceBy(1);
      await waitFor(() => h.saveBufferCalls.length === 1);
      expect(h.saveBufferCalls[0]).toEqual({
        uri: entry.uri,
        content: 'one edited',
        baseEtag: 'e1',
      });

      await h.store.save(entry);
      expect(h.clearBufferCalls).toContain(entry.uri);
    });

    it('does not persist a buffer that returned to clean before the debounce fires', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'one');

      bufferHandle(entry).setText('one edited');
      await waitFor(() => entry.dirty);
      bufferHandle(entry).setText('one');
      await waitFor(() => !entry.dirty);

      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.clearBufferCalls.includes(entry.uri));
      expect(h.saveBufferCalls).toHaveLength(0);
    });

    it('writes a pending backup at once when flushed, and only once', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/src/index.ts', 'one');
      await expect(h.store.flushPendingBackups()).resolves.toBe(0);
      bufferHandle(entry).setText('typed just before restart');

      await expect(h.store.flushPendingBackups()).resolves.toBe(1);
      expect(h.saveBufferCalls).toHaveLength(1);
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await h.store.flushPendingBackups();
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(h.saveBufferCalls).toEqual([
        { uri: entry.uri, content: 'typed just before restart', baseEtag: 'e1' },
      ]);
    });

    it('flushes when the window loses focus or is hidden', () => {
      const store = { flushPendingBackups: vi.fn() };
      const win = new EventTarget();
      const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
      const stop = flushBackupsWhenWindowLeaves(store, win, doc);

      win.dispatchEvent(new Event('blur'));
      doc.dispatchEvent(new Event('visibilitychange'));
      doc.visibilityState = 'hidden';
      doc.dispatchEvent(new Event('visibilitychange'));
      stop();
      win.dispatchEvent(new Event('blur'));

      expect(store.flushPendingBackups).toHaveBeenCalledTimes(2);
    });

    it('removes the backup when the disk catches up to the buffer', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      const { entry } = await openReady(h, path, 'v1');
      bufferHandle(entry).setText('v2');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.has(entry.uri));

      // Another program writes exactly the buffer text, then moves on.
      h.publish(h.diskKey(path), textContent('v2', 'e2'));
      await waitFor(() => !entry.dirty);
      await waitFor(() => !h.backups.has(entry.uri));
      h.publish(h.diskKey(path), textContent('v3', 'e3'));
      await waitFor(() => bufferHandle(entry).getText() === 'v3');

      expect(h.backups.has(entry.uri)).toBe(false);
    });

    it('removes the backup as soon as an undo returns the buffer to the disk text', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/src/index.ts', 'one');
      bufferHandle(entry).setText('one edited');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.has(entry.uri));

      bufferHandle(entry).setText('one');

      await waitFor(() => !h.backups.has(entry.uri));
    });

    it('removes every backup on Save All', async () => {
      const h = start();
      const a = await openReady(h, '/repo/a.ts', 'aaa');
      const b = await openReady(h, '/repo/b.ts', 'bbb');
      bufferHandle(a.entry).setText('aaa edited');
      bufferHandle(b.entry).setText('bbb edited');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.size === 2);

      await expect(h.store.saveAllDirty()).resolves.toBe(true);

      await waitFor(() => h.backups.size === 0);
    });

    it('keeps no backup for an oversized buffer that is renamed', async () => {
      const h = start();
      const from = hostFileRefFromNativePath('/repo/a.ts');
      const to = hostFileRefFromNativePath('/repo/b.ts');
      const { entry } = await openReady(h, '/repo/a.ts', 'small');
      bufferHandle(entry).setText('x'.repeat(MAX_BUFFER_BACKUP_CHARS + 1));
      await waitFor(() => entry.dirty);

      await h.store.rekey(from, to);
      h.publish(h.diskKey('/repo/b.ts'), textContent('small', 'e1'));
      await waitFor(() => entry.status.kind === 'ready');

      expect(h.saveBufferCalls).toEqual([]);
      expect(h.backups.size).toBe(0);
    });

    it('removes the backup when the buffer is discarded', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/src/index.ts', 'one');
      bufferHandle(entry).setText('one edited');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.has(entry.uri));

      h.store.reloadFromDisk(entry);

      await waitFor(() => !h.backups.has(entry.uri));
      expect(bufferHandle(entry).getText()).toBe('one');
    });

    it('keeps no backup for a buffer over the size cap', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/src/index.ts', 'one');
      bufferHandle(entry).setText('small edit');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.has(entry.uri));

      bufferHandle(entry).setText('x'.repeat(MAX_BUFFER_BACKUP_CHARS + 1));
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);

      await waitFor(() => !h.backups.has(entry.uri));
      expect(h.saveBufferCalls).toHaveLength(1);
      expect(entry.dirty).toBe(true);
    });
  });

  describe('rename re-key', () => {
    it('re-keys an entry preserving buffer text and dirty state and transfers the recovery row', async () => {
      const h = start();
      const fromPath = '/repo/a.ts';
      const toPath = '/repo/b.ts';
      const from = hostFileRefFromNativePath(fromPath);
      const to = hostFileRefFromNativePath(toPath);
      const { entry } = await openReady(h, fromPath, 'hello');
      const oldUri = entry.uri;
      const oldBuffer = bufferHandle(entry);
      const oldDisk = entry.handleFor(DISK) as FakeFacetHandle;

      oldBuffer.setText('hello world');
      await waitFor(() => entry.dirty);

      await h.store.rekey(from, to);

      expect(h.store.peek(from)).toBeUndefined();
      expect(h.store.peek(to)).toBe(entry);
      expect(entry.uri).toBe(encodeResourceUri(to));
      expect(entry.dirty).toBe(true);
      expect(h.saveBufferCalls).toContainEqual({
        uri: entry.uri,
        content: 'hello world',
        baseEtag: 'e1',
      });
      expect(h.clearBufferCalls).toContain(oldUri);
      expect(oldBuffer.disposed).toBe(true);
      expect(oldDisk.disposed).toBe(true);

      // A move keeps the content, and with it the etag.
      h.publish(h.diskKey(toPath), textContent('hello', 'e1'));
      await waitFor(() => entry.status.kind === 'ready');
      await waitFor(() => entry.handleFor(BUFFER) !== undefined);

      const newBuffer = bufferHandle(entry);
      expect(newBuffer).not.toBe(oldBuffer);
      expect(newBuffer.descriptor.uri).toBe(entry.uri);
      expect(newBuffer.getText()).toBe('hello world');
      expect(entry.dirty).toBe(true);
      // The rename did not create a conflict: the disk did not change under the base.
      expect(entry.conflicted).toBe(false);
    });
  });

  describe('typing while a rename is in progress', () => {
    const from = hostFileRefFromNativePath('/repo/a.ts');
    const to = hostFileRefFromNativePath('/repo/b.ts');

    /** Renames a.ts and changes its buffer to `text` while the backup write is pending. */
    async function renameWhileTyping(h: Harness, entry: OpenFileEntry, text: string) {
      const pending = deferred<void>();
      h.beforeSaveBuffer.mockImplementationOnce(() => pending.promise);
      const renaming = h.store.rekey(from, to);
      await waitFor(() => h.saveBufferCalls.length === 1);
      bufferHandle(entry).setText(text);
      pending.resolve();
      await renaming;
    }

    it('rekey keeps text typed while the backup write is pending', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/a.ts', 'one');
      bufferHandle(entry).setText('one t');

      await renameWhileTyping(h, entry, 'one typed');
      h.publish(h.diskKey('/repo/b.ts'), textContent('one', 'e1'));
      await waitFor(() => entry.handleFor(BUFFER) !== undefined);

      expect(bufferHandle(entry).getText()).toBe('one typed');
      expect(entry.dirty).toBe(true);
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.get(entry.uri)?.content === 'one typed');
    });

    it('leaves no backup when the edit was undone meanwhile', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/a.ts', 'one');
      bufferHandle(entry).setText('one t');

      await renameWhileTyping(h, entry, 'one');
      h.publish(h.diskKey('/repo/b.ts'), textContent('one', 'e1'));
      await waitFor(() => entry.handleFor(BUFFER) !== undefined);

      expect(bufferHandle(entry).getText()).toBe('one');
      expect(entry.dirty).toBe(false);
      await waitFor(() => !h.backups.has(entry.uri));
    });

    it('backs up the newest text when the new path is already open', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/a.ts', 'one');
      await openReady(h, '/repo/b.ts', 'other', 'b1');
      bufferHandle(entry).setText('one t');

      await renameWhileTyping(h, entry, 'one typed');

      await waitFor(() => h.backups.get(encodeResourceUri(to))?.content === 'one typed');
    });
  });

  describe('rename keeps the disk version an edit started from', () => {
    it('keeps unsaved edits through a second rename before the first one reloaded', async () => {
      const h = start();
      const a = hostFileRefFromNativePath('/repo/a.ts');
      const b = hostFileRefFromNativePath('/repo/b.ts');
      const c = hostFileRefFromNativePath('/repo/c.ts');
      const { entry } = await openReady(h, '/repo/a.ts', 'aaa', 'e1');
      bufferHandle(entry).setText('aaa edited');
      await waitFor(() => entry.dirty);

      await h.store.rekey(a, b);
      await h.store.rekey(b, c); // b.ts never loaded in between
      h.publish(h.diskKey('/repo/b.ts'), textContent('aaa', 'e1'));
      h.publish(h.diskKey('/repo/c.ts'), textContent('aaa', 'e1'));
      await waitFor(() => entry.handleFor(BUFFER) !== undefined);

      expect(bufferHandle(entry).getText()).toBe('aaa edited');
      expect(entry.dirty).toBe(true);
      expect(h.backups.get(encodeResourceUri(c))).toEqual({
        content: 'aaa edited',
        baseEtag: 'e1',
      });
      expect(h.backups.has(encodeResourceUri(a))).toBe(false);
      expect(h.backups.has(encodeResourceUri(b))).toBe(false);
    });

    it('marks the renamed buffer conflicted when the file changed meanwhile', async () => {
      const h = start();
      const from = hostFileRefFromNativePath('/repo/a.ts');
      const to = hostFileRefFromNativePath('/repo/b.ts');
      const { entry } = await openReady(h, '/repo/a.ts', 'hello', 'e1');
      bufferHandle(entry).setText('my edit');
      await waitFor(() => entry.dirty);

      await h.store.rekey(from, to);
      h.publish(h.diskKey('/repo/b.ts'), textContent('agent rewrite', 'e9'));
      await waitFor(() => entry.handleFor(BUFFER) !== undefined);

      expect(bufferHandle(entry).getText()).toBe('my edit');
      await waitFor(() => entry.conflicted);
      expect(h.backups.get(entry.uri)?.baseEtag).toBe('e1');
      expect(await h.store.save(entry)).toEqual(err({ type: 'conflict' }));
    });

    it('restores a renamed backup as conflicted after the file changed', async () => {
      const h = start();
      const from = hostFileRefFromNativePath('/repo/a.ts');
      const to = hostFileRefFromNativePath('/repo/b.ts');
      const first = await openReady(h, '/repo/a.ts', 'hello', 'e1');
      bufferHandle(first.entry).setText('my edit');
      await waitFor(() => first.entry.dirty);
      await h.store.rekey(from, to);
      const row = h.backups.get(encodeResourceUri(to));
      expect(row).toEqual({ content: 'my edit', baseEtag: 'e1' });

      // Emdash ends; another program rewrites b.ts; the next run opens it.
      const h2 = start();
      h2.backups.set(encodeResourceUri(to), row!);
      const reopened = await openReady(h2, '/repo/b.ts', 'agent rewrite', 'e9');

      await waitFor(() => reopened.entry.dirty);
      expect(reopened.entry.conflicted).toBe(true);
    });
  });

  describe('a rename onto a file that is already open keeps the unsaved text as its backup', () => {
    const from = hostFileRefFromNativePath('/repo/a.ts');
    const to = hostFileRefFromNativePath('/repo/b.ts');

    it('leaves the open buffer following the disk and restores the text on its next open', async () => {
      const h = start();
      const moved = await openReady(h, '/repo/a.ts', 'A', 'a1');
      const target = await openReady(h, '/repo/b.ts', 'old b', 'b1');
      bufferHandle(moved.entry).setText('A edited');
      await waitFor(() => moved.entry.dirty);

      await h.store.rekey(from, to);
      h.publish(h.diskKey('/repo/b.ts'), textContent('A', 'a1'));
      await waitFor(() => bufferHandle(target.entry).getText() === 'A');

      expect(target.entry.dirty).toBe(false);
      expect(h.backups.get(encodeResourceUri(to))).toEqual({ content: 'A edited', baseEtag: 'a1' });

      target.bufferLease.release();
      target.diskLease.release();
      await h.clock.advanceBy(OPEN_FILE_LINGER_MS);
      await waitFor(() => h.store.peek(to) === undefined);
      const reopened = await openReady(h, '/repo/b.ts', 'A', 'a1');
      await waitFor(() => reopened.entry.dirty);
      expect(bufferHandle(reopened.entry).getText()).toBe('A edited');
      expect(reopened.entry.conflicted).toBe(false);
      expect(toastInfo).toHaveBeenCalledOnce();
    });

    it('keeps it for a file held only as a diff, and restores it when the file opens', async () => {
      const h = start();
      const moved = await openReady(h, '/repo/a.ts', 'A', 'a1');
      const diff = h.store.acquire(to, { kind: 'git', ref: HEAD_REF });
      h.publish(h.gitKey('/repo/b.ts', HEAD_REF), textContent('old b', 'g1'));
      bufferHandle(moved.entry).setText('A edited');
      await waitFor(() => moved.entry.dirty);

      await h.store.rekey(from, to);
      expect(h.backups.get(encodeResourceUri(to))).toEqual({ content: 'A edited', baseEtag: 'a1' });

      const reopened = await openReady(h, '/repo/b.ts', 'A', 'a1');
      await waitFor(() => reopened.entry.dirty);
      expect(bufferHandle(reopened.entry).getText()).toBe('A edited');
      diff.release();
    });

    it('keeps the destination equal to the disk when the edit equals its old text', async () => {
      const h = start();
      const moved = await openReady(h, '/repo/a.ts', 'A', 'a1');
      const target = await openReady(h, '/repo/b.ts', 'old b', 'b1');
      bufferHandle(moved.entry).setText('old b');
      await waitFor(() => moved.entry.dirty);

      await h.store.rekey(from, to);
      h.publish(h.diskKey('/repo/b.ts'), textContent('A', 'a1'));
      await waitFor(() => target.entry.handleFor(DISK)?.getText() === 'A');

      expect(bufferHandle(target.entry).getText()).toBe('A');
      expect(target.entry.dirty).toBe(false);
      h.store.reloadFromDisk(target.entry);
      expect(bufferHandle(target.entry).getText()).toBe('A');
      expect(h.backups.get(encodeResourceUri(to))?.content).toBe('old b');
    });

    it('keeps the newest disk snapshot when the destination changes during the rename', async () => {
      const h = start();
      const moved = await openReady(h, '/repo/a.ts', 'A', 'a1');
      const target = await openReady(h, '/repo/b.ts', 'old b', 'b1');
      bufferHandle(moved.entry).setText('A edited');
      await waitFor(() => moved.entry.dirty);
      const pending = deferred<void>();
      h.beforeClear.mockImplementationOnce(() => pending.promise);

      const renaming = h.store.rekey(from, to);
      await waitFor(() => h.beforeClear.mock.calls.length === 1);
      h.publish(h.diskKey('/repo/b.ts'), textContent('newer b', 'b9'));
      await waitFor(() => target.entry.handleFor(DISK)?.getText() === 'newer b');
      pending.resolve();
      await renaming;

      expect(bufferHandle(target.entry).getText()).toBe('newer b');
      h.store.reloadFromDisk(target.entry);
      expect(bufferHandle(target.entry).getText()).toBe('newer b');
      expect(target.entry.dirty).toBe(false);
    });

    it("keeps the open file's own unsaved edits and backup when it already has some", async () => {
      const h = start();
      const moved = await openReady(h, '/repo/a.ts', 'aaa');
      const target = await openReady(h, '/repo/b.ts', 'bbb');
      bufferHandle(target.entry).setText('bbb mine');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.has(target.entry.uri));
      bufferHandle(moved.entry).setText('aaa edited');
      await waitFor(() => moved.entry.dirty);

      await h.store.rekey(from, to);

      expect(bufferHandle(target.entry).getText()).toBe('bbb mine');
      expect(h.backups.get(target.entry.uri)?.content).toBe('bbb mine');
    });

    it('keeps the unsaved text of both files when both have some', async () => {
      const h = start();
      const moved = await openReady(h, '/repo/a.ts', 'aaa', 'a1');
      const target = await openReady(h, '/repo/b.ts', 'bbb', 'b1');
      bufferHandle(target.entry).setText('bbb mine');
      bufferHandle(moved.entry).setText('aaa edited');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.size === 2);

      await h.store.rekey(from, to);
      h.publish(h.diskKey('/repo/a.ts'), unavailableContent('not-found'));
      h.publish(h.diskKey('/repo/b.ts'), textContent('aaa', 'a1'));
      await waitFor(() => target.entry.conflicted);

      expect(bufferHandle(target.entry).getText()).toBe('bbb mine');
      expect(h.backups.get(encodeResourceUri(to))?.content).toBe('bbb mine');
      expect(h.backups.get(encodeResourceUri(from))).toEqual({
        content: 'aaa edited',
        baseEtag: 'a1',
      });
      expect(h.store.peek(from)).toBe(moved.entry);
      await waitFor(() => moved.entry.status.kind === 'orphaned');
      expect(moved.entry.dirty).toBe(true);
      expect(bufferHandle(moved.entry).getText()).toBe('aaa edited');

      // Creating the file again makes the text usable, and saving it asks first.
      h.publish(h.diskKey('/repo/a.ts'), textContent('', 'new'));
      await waitFor(() => moved.entry.status.kind === 'ready');
      expect(await h.store.save(moved.entry)).toEqual(err({ type: 'conflict' }));
      expect(await h.store.save(moved.entry, { overwrite: true })).toEqual(ok(undefined));
      const disk = h.diskContent(h.diskKey('/repo/a.ts'));
      expect(disk?.kind === 'text' && disk.content).toBe('aaa edited');
    });

    it('keeps both texts when the open file is first edited during the rename', async () => {
      const h = start();
      const moved = await openReady(h, '/repo/a.ts', 'aaa', 'a1');
      const target = await openReady(h, '/repo/b.ts', 'bbb', 'b1');
      bufferHandle(moved.entry).setText('aaa edited');
      const pending = deferred<void>();
      h.beforeSaveBuffer.mockImplementationOnce(() => pending.promise);

      const renaming = h.store.rekey(from, to);
      await waitFor(() => h.saveBufferCalls.length === 1);
      bufferHandle(target.entry).setText('bbb mine');
      pending.resolve();
      await renaming;

      expect(h.store.peek(from)).toBe(moved.entry);
      expect(bufferHandle(moved.entry).getText()).toBe('aaa edited');
      expect(bufferHandle(target.entry).getText()).toBe('bbb mine');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.get(encodeResourceUri(from))?.content === 'aaa edited');
      await waitFor(() => h.backups.get(encodeResourceUri(to))?.content === 'bbb mine');
    });

    describe('backs up the text that stays at the old path before the rename resolves', () => {
      const kept = { content: 'aaa edited', baseEtag: 'a1' };

      /** Both files open, with the renamed one edited and the backup delay not yet passed. */
      async function editedAndOpen(h: Harness) {
        const moved = await openReady(h, '/repo/a.ts', 'aaa', 'a1');
        const target = await openReady(h, '/repo/b.ts', 'bbb', 'b1');
        bufferHandle(moved.entry).setText('aaa edited');
        return { moved, target };
      }

      it('when both files were edited just before it', async () => {
        const h = start();
        const { target } = await editedAndOpen(h);
        bufferHandle(target.entry).setText('bbb mine');
        expect(h.backups.size).toBe(0);

        expect(await h.store.rekey(from, to)).toBe('kept-old-path');

        expect(h.backups.get(encodeResourceUri(from))).toEqual(kept);
      });

      it('when the open file is first edited during it', async () => {
        const h = start();
        const { target } = await editedAndOpen(h);
        const pending = deferred<void>();
        h.beforeSaveBuffer.mockImplementationOnce(() => pending.promise);

        const renaming = h.store.rekey(from, to);
        await waitFor(() => h.saveBufferCalls.length === 1);
        bufferHandle(target.entry).setText('bbb mine');
        pending.resolve();
        expect(await renaming).toBe('kept-old-path');

        expect(h.backups.get(encodeResourceUri(from))).toEqual(kept);
      });

      it('and keeps a refused backup pending', async () => {
        const h = start();
        const { target } = await editedAndOpen(h);
        bufferHandle(target.entry).setText('bbb mine');
        h.beforeSaveBuffer.mockRejectedValueOnce(new Error('database is locked'));

        expect(await h.store.rekey(from, to)).toBe('kept-old-path');
        expect(h.saveBufferCalls.map((call) => call.uri)).toEqual([encodeResourceUri(from)]);
        expect(h.backups.size).toBe(0);

        await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
        await waitFor(() => h.backups.has(encodeResourceUri(from)));
        expect(h.backups.get(encodeResourceUri(from))).toEqual(kept);
      });
    });
  });

  describe('a late backup never replaces what the user did meanwhile', () => {
    it.each([
      [
        'a plain edit',
        async (_h: Harness, buffer: FacetHandle) => {
          buffer.setText('typed after restart');
        },
      ],
      [
        'an undo back to the disk text',
        async (_h: Harness, buffer: FacetHandle) => {
          buffer.setText('typed');
          buffer.setText('disk text');
        },
      ],
      [
        'a save',
        async (h: Harness, buffer: FacetHandle, entry: OpenFileEntry) => {
          buffer.setText('saved now');
          expect(await h.store.save(entry)).toEqual(ok(undefined));
        },
      ],
      [
        'a discard',
        async (h: Harness, buffer: FacetHandle, entry: OpenFileEntry) => {
          buffer.setText('thrown away');
          h.store.reloadFromDisk(entry);
        },
      ],
    ])('skips the backup after %s', async (_name, act) => {
      const h = start();
      const path = '/repo/src/index.ts';
      h.backups.set(h.diskKey(path).uri, { content: 'old backup', baseEtag: 'e1' });
      const pending = deferred<void>();
      h.beforeGetBuffer.mockImplementationOnce(() => pending.promise);
      const { entry } = await openReady(h, path, 'disk text', 'e1');
      const buffer = bufferHandle(entry);
      const before = buffer.getText();

      await act(h, buffer, entry);
      const after = buffer.getText();
      pending.resolve();
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(buffer.getText()).toBe(after);
      expect(after).not.toBe('old backup');
      expect(before).toBe('disk text');
      expect(toastInfo).not.toHaveBeenCalled();
    });
  });

  describe('lifetimes', () => {
    it('releases facet handles and wire subscriptions together after the 15 s linger', async () => {
      const h = start();
      const { entry, bufferLease, diskLease } = await openReady(h, '/repo/src/index.ts', 'one');
      const buffer = bufferHandle(entry);
      const disk = entry.handleFor(DISK) as FakeFacetHandle;
      expect(h.leases.acquired).toBeGreaterThan(0);

      bufferLease.release();
      diskLease.release();
      await h.clock.advanceBy(OPEN_FILE_LINGER_MS - 1);
      expect(buffer.disposed).toBe(false);
      expect(h.store.peek(hostFileRefFromNativePath('/repo/src/index.ts'))).toBe(entry);

      await h.clock.advanceBy(1);
      expect(buffer.disposed).toBe(true);
      expect(disk.disposed).toBe(true);
      expect(h.store.peek(hostFileRefFromNativePath('/repo/src/index.ts'))).toBeUndefined();
      await waitFor(() => h.leases.released === h.leases.acquired);
    });

    it('re-acquiring within the linger window keeps the entry and subscription alive', async () => {
      const h = start();
      const ref = hostFileRefFromNativePath('/repo/src/index.ts');
      const { entry, bufferLease, diskLease } = await openReady(h, '/repo/src/index.ts', 'one');
      diskLease.release();
      bufferLease.release();

      await h.clock.advanceBy(OPEN_FILE_LINGER_MS - 1000);
      const again = h.store.acquire(ref, BUFFER);
      expect(again.entry).toBe(entry);

      await h.clock.advanceBy(OPEN_FILE_LINGER_MS * 2);
      expect(bufferHandle(entry).disposed).toBe(false);
      expect(h.store.peek(ref)).toBe(entry);
      // No re-resolve happened: the original subscription stayed live.
      expect(h.resolves).toHaveLength(1);
    });

    it('ref-counts acquirers: one release does not start the linger', async () => {
      const h = start();
      const ref = hostFileRefFromNativePath('/repo/src/index.ts');
      const leaseA = h.store.acquire(ref, BUFFER);
      const leaseB = h.store.acquire(ref, BUFFER);
      h.publish(h.diskKey('/repo/src/index.ts'), textContent('one', 'e1'));
      await waitFor(() => leaseA.entry.status.kind === 'ready');

      leaseA.release();
      leaseA.release(); // double release is a no-op
      await h.clock.advanceBy(OPEN_FILE_LINGER_MS * 2);
      expect(h.store.peek(ref)).toBe(leaseB.entry);

      leaseB.release();
      await h.clock.advanceBy(OPEN_FILE_LINGER_MS);
      expect(h.store.peek(ref)).toBeUndefined();
    });

    it('never evicts a dirty buffer; eviction resumes once the buffer is saved', async () => {
      const h = start();
      const ref = hostFileRefFromNativePath('/repo/src/index.ts');
      const { entry, bufferLease, diskLease } = await openReady(h, '/repo/src/index.ts', 'one');
      diskLease.release();

      bufferHandle(entry).setText('one edited');
      await waitFor(() => entry.dirty);
      bufferLease.release();

      await h.clock.advanceBy(OPEN_FILE_LINGER_MS * 4);
      expect(bufferHandle(entry).disposed).toBe(false);
      expect(h.store.peek(ref)).toBe(entry);

      const saved = await h.store.save(entry);
      expect(saved).toEqual(ok(undefined));
      await h.clock.advanceBy(OPEN_FILE_LINGER_MS);
      expect(h.store.peek(ref)).toBeUndefined();
      await waitFor(() => h.leases.released === h.leases.acquired);
    });
  });

  describe('discarding the unsaved buffers of a deleted workspace', () => {
    it('discards dirty buffers under the root and keeps the rest', async () => {
      const h = start();
      const inside = await openReady(h, '/repo/task-a/a.txt', 'aaa');
      const sibling = await openReady(h, '/repo/task-ab/b.txt', 'bbb');
      bufferHandle(inside.entry).setText('aaa edited');
      bufferHandle(sibling.entry).setText('bbb edited');
      await waitFor(() => inside.entry.dirty && sibling.entry.dirty);

      h.store.discardUnder(hostFileRefFromNativePath('/repo/task-a'));

      expect(h.store.dirtyEntries()).toEqual([sibling.entry]);
      expect(bufferHandle(inside.entry).getText()).toBe('aaa');
    });
  });

  describe('discarding files the user deleted in Emdash', () => {
    const fileRef = hostFileRefFromNativePath;
    const uriOf = (path: string) => encodeResourceUri(fileRef(path));
    const deletedFile = (path: string) => ({ ref: fileRef(path), includeDescendants: false });
    const deletedFolder = (path: string) => ({ ref: fileRef(path), includeDescendants: true });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    /** Opens `path`, edits it and waits for its backup. */
    async function openUnsaved(h: Harness, path: string) {
      const opened = await openReady(h, path, 'disk');
      bufferHandle(opened.entry).setText('unsaved');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.backups.has(opened.entry.uri));
      return opened;
    }

    /** Outlasts every delayed backup, then checks that nothing unsaved is left at `path`. */
    async function expectDiscarded(h: Harness, path: string) {
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await h.store.flushPendingBackups();
      await settle();
      expect(h.store.dirtyEntries().map((entry) => entry.uri)).not.toContain(uriOf(path));
      expect(h.store.peek(fileRef(path))?.conflicted ?? false).toBe(false);
      expect(h.backups.has(uriOf(path))).toBe(false);
    }

    it('drops the edits and the backup, and a new file there opens with its own text', async () => {
      const h = start();
      const opened = await openUnsaved(h, '/repo/a.ts');

      h.store.discardDeleted(deletedFile('/repo/a.ts'));
      opened.bufferLease.release();
      opened.diskLease.release();

      // Nothing lingers, so reopening the path does not depend on the old file's watch.
      expect(h.store.peek(fileRef('/repo/a.ts'))).toBeUndefined();
      await expectDiscarded(h, '/repo/a.ts');

      const recreated = await openReady(h, '/repo/a.ts', 'new file', 'e2');
      await settle();
      expect(bufferHandle(recreated.entry).getText()).toBe('new file');
      expect(recreated.entry.dirty).toBe(false);
      expect(toastInfo).not.toHaveBeenCalled();
    });

    it('covers everything below a folder but no path that only shares its prefix', async () => {
      const h = start();
      const gone = ['/repo/dir/a.ts', '/repo/dir/sub/deep/b.ts'];
      const kept = ['/repo/dir2/a.ts', '/repo/dir-backup.ts', '/repo/other.ts'];
      const entries = new Map<string, OpenFileEntry>();
      for (const path of [...gone, ...kept]) entries.set(path, (await openUnsaved(h, path)).entry);
      const remote = h.store.acquire(hostFileRefFromNativePath('/repo/dir/a.ts', 'ssh-1'), BUFFER);
      h.publish({ uri: remote.entry.uri, source: 'disk' }, textContent('disk', 'e1'));
      await waitFor(() => remote.entry.handleFor(BUFFER) !== undefined);
      bufferHandle(remote.entry).setText('unsaved on another host');

      h.store.discardDeleted(deletedFolder('/repo/dir'));

      for (const path of gone) await expectDiscarded(h, path);
      for (const path of kept) {
        expect(entries.get(path)!.dirty).toBe(true);
        expect(bufferHandle(entries.get(path)!).getText()).toBe('unsaved');
        expect(h.backups.get(uriOf(path))?.content).toBe('unsaved');
      }
      expect(remote.entry.dirty).toBe(true);
    });

    it('drops text a rename carried to a path that was deleted before it loaded', async () => {
      const h = start();
      const { entry, bufferLease, diskLease } = await openUnsaved(h, '/repo/a.ts');
      await h.store.rekey(fileRef('/repo/a.ts'), fileRef('/repo/b.ts'));
      expect(entry.dirty).toBe(true);
      expect(entry.handleFor(BUFFER)).toBeUndefined();
      expect(h.backups.get(uriOf('/repo/b.ts'))?.content).toBe('unsaved');

      h.store.discardDeleted(deletedFile('/repo/b.ts'));
      await expectDiscarded(h, '/repo/b.ts');

      // The read of the renamed file was already on its way.
      h.publish(h.diskKey('/repo/b.ts'), textContent('disk', 'e1'));
      await waitFor(() => entry.handleFor(BUFFER) !== undefined);
      expect(bufferHandle(entry).getText()).toBe('disk');
      await expectDiscarded(h, '/repo/b.ts');

      bufferLease.release();
      diskLease.release();
      expect(h.store.peek(fileRef('/repo/b.ts'))).toBeUndefined();
    });

    it('does not restore a backup whose lookup was running when the file was deleted', async () => {
      const h = start();
      const lookup = deferred<void>();
      h.beforeGetBuffer.mockImplementation(() => lookup.promise);
      h.backups.set(uriOf('/repo/a.ts'), { content: 'from the last run', baseEtag: 'e1' });
      const { entry } = await openReady(h, '/repo/a.ts', 'disk');

      h.store.discardDeleted(deletedFile('/repo/a.ts'));
      lookup.resolve();

      await expectDiscarded(h, '/repo/a.ts');
      expect(bufferHandle(entry).getText()).toBe('disk');
    });

    it('drops the backup of a file that is not open', async () => {
      const h = start();
      h.backups.set(uriOf('/repo/a.ts'), { content: 'from the last run' });
      h.store.discardDeleted(deletedFile('/repo/a.ts'));
      await expectDiscarded(h, '/repo/a.ts');
    });

    it('drops and evicts an unsaved file that no tab holds any more', async () => {
      const h = start();
      const { bufferLease, diskLease } = await openUnsaved(h, '/repo/a.ts');
      bufferLease.release();
      diskLease.release();
      expect(h.store.dirtyEntries()).toHaveLength(1);

      h.store.discardDeleted(deletedFile('/repo/a.ts'));

      expect(h.store.peek(fileRef('/repo/a.ts'))).toBeUndefined();
      await expectDiscarded(h, '/repo/a.ts');
    });

    it('removes a backup whose write lands after the delete', async () => {
      const h = start();
      const { entry } = await openReady(h, '/repo/a.ts', 'disk');
      const write = deferred<void>();
      h.beforeSaveBuffer.mockImplementationOnce(() => write.promise);
      bufferHandle(entry).setText('unsaved');
      await h.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => h.saveBufferCalls.length === 1);

      h.store.discardDeleted(deletedFile('/repo/a.ts'));
      await settle();
      write.resolve();

      await expectDiscarded(h, '/repo/a.ts');
    });

    it.each(['lands', 'conflicts'] as const)(
      'stays discarded when a save in flight %s after the delete',
      async (outcome) => {
        const h = start();
        const { entry } = await openUnsaved(h, '/repo/a.ts');
        const write = deferred<void>();
        h.beforeWrite.mockImplementationOnce(() => write.promise);
        const saving = h.store.save(entry);
        await waitFor(() => h.beforeWrite.mock.calls.length === 1);

        h.store.discardDeleted(deletedFile('/repo/a.ts'));
        if (outcome === 'conflicts') {
          h.publish(h.diskKey('/repo/a.ts'), unavailableContent('not-found'));
        }
        write.resolve();

        expect(await saving).toEqual(ok(undefined));
        expect(entry.saving).toBe(false);
        await expectDiscarded(h, '/repo/a.ts');
      }
    );

    it('leaves a file deleted outside Emdash unsaved, with its backup', async () => {
      const h = start();
      const { entry } = await openUnsaved(h, '/repo/a.ts');
      h.publish(h.diskKey('/repo/a.ts'), unavailableContent('not-found'));
      await waitFor(() => entry.status.kind === 'orphaned');
      await settle();

      expect(h.store.dirtyEntries()).toEqual([entry]);
      expect(bufferHandle(entry).getText()).toBe('unsaved');
      expect(h.backups.get(entry.uri)?.content).toBe('unsaved');
    });
  });

  describe('restoring a backup when the file opens again', () => {
    it('brings the backed-up text back as unsaved and says so once', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      h.backups.set(h.diskKey(path).uri, { content: 'recovered edits', baseEtag: 'e1' });

      const { entry } = await openReady(h, path, 'disk text', 'e1');

      await waitFor(() => entry.dirty);
      expect(bufferHandle(entry).getText()).toBe('recovered edits');
      expect(entry.conflicted).toBe(false);
      expect(toastInfo).toHaveBeenCalledOnce();
      expect(toastInfo.mock.calls[0][0]).toBe('Unsaved changes to index.ts were restored');

      expect(await h.store.save(entry)).toEqual(ok(undefined));
      const disk = h.diskContent(h.diskKey(path));
      expect(disk?.kind === 'text' && disk.content).toBe('recovered edits');
      expect(h.backups.has(entry.uri)).toBe(false);
    });

    it('marks the buffer conflicted when the file on disk changed since the backup', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      h.backups.set(h.diskKey(path).uri, { content: 'recovered edits', baseEtag: 'e0' });

      const { entry } = await openReady(h, path, 'changed elsewhere', 'e1');

      await waitFor(() => entry.dirty);
      expect(bufferHandle(entry).getText()).toBe('recovered edits');
      expect(entry.conflicted).toBe(true);
      expect(toastInfo.mock.calls[0][1]).toEqual({
        description:
          'The file on disk has changed since then. Saving will ask which version to keep.',
      });
      expect(h.backups.get(entry.uri)?.content).toBe('recovered edits');
    });

    it('drops a backup that matches the file on disk without telling the user', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      h.backups.set(h.diskKey(path).uri, { content: 'disk text', baseEtag: 'e0' });

      const { entry } = await openReady(h, path, 'disk text', 'e1');

      await waitFor(() => !h.backups.has(entry.uri));
      expect(entry.dirty).toBe(false);
      expect(toastInfo).not.toHaveBeenCalled();
    });

    it("drops a saved file's backup whose clear failed instead of restoring it", async () => {
      const path = '/repo/src/index.ts';
      const first = start();
      const { entry } = await openReady(first, path, 'disk text', 'e1');
      bufferHandle(entry).setText('saved text');
      await first.clock.advanceBy(BUFFER_AUTOSAVE_DEBOUNCE_MS);
      await waitFor(() => first.backups.has(entry.uri));
      first.beforeClear.mockImplementationOnce(() => Promise.reject(new Error('locked')));
      const row = first.backups.get(entry.uri)!;
      expect(await first.store.save(entry)).toEqual(ok(undefined));
      // The store was locked: the clear failed and the row survived the app's end.
      const disk = first.diskContent(first.diskKey(path));

      const next = start();
      next.backups.set(entry.uri, row);
      const reopened = await openReady(
        next,
        path,
        'saved text',
        disk?.kind === 'text' ? disk.etag : 'e2'
      );

      await waitFor(() => !next.backups.has(entry.uri));
      expect(reopened.entry.dirty).toBe(false);
      expect(toastInfo).not.toHaveBeenCalled();
    });

    it('retries a failed lookup and restores the backup', async () => {
      const h = start();
      const path = '/repo/src/index.ts';
      h.backups.set(h.diskKey(path).uri, { content: 'recovered edits', baseEtag: 'e1' });
      h.beforeGetBuffer.mockImplementationOnce(() => Promise.reject(new Error('locked')));

      const { entry } = await openReady(h, path, 'disk text', 'e1');
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(entry.dirty).toBe(false);

      await h.clock.advanceBy(BACKUP_LOOKUP_RETRY_MS);
      await waitFor(() => entry.dirty);
      expect(bufferHandle(entry).getText()).toBe('recovered edits');
      expect(toastInfo).toHaveBeenCalledOnce();
    });

    it('stops retrying a failed lookup once the closed file is torn down', async () => {
      const h = start();
      h.beforeGetBuffer.mockImplementation(() => Promise.reject(new Error('locked')));
      const { bufferLease, diskLease } = await openReady(h, '/repo/src/index.ts', 'disk', 'e1');
      bufferLease.release();
      diskLease.release();
      const tick = async (ms: number) => {
        await h.clock.advanceBy(ms);
        await new Promise((resolve) => setTimeout(resolve, 2));
      };
      // The buffer lingers 15 s after close and retries meanwhile; then it is torn down.
      let elapsed = 0;
      while (elapsed + BACKUP_LOOKUP_RETRY_MS < OPEN_FILE_LINGER_MS) {
        await tick(BACKUP_LOOKUP_RETRY_MS);
        elapsed += BACKUP_LOOKUP_RETRY_MS;
      }
      await tick(OPEN_FILE_LINGER_MS - elapsed);
      const lookups = h.beforeGetBuffer.mock.calls.length;

      for (let i = 0; i < 5; i += 1) await tick(BACKUP_LOOKUP_RETRY_MS);

      expect(h.beforeGetBuffer.mock.calls.length).toBe(lookups);
      h.beforeGetBuffer.mockReset();
    });
  });

  describe('dirty-entry enumeration (quit guards)', () => {
    it('enumerates, saves, and discards dirty entries across files', async () => {
      const h = start();
      const a = await openReady(h, '/repo/a.ts', 'aaa');
      const b = await openReady(h, '/repo/b.ts', 'bbb');

      bufferHandle(a.entry).setText('aaa edited');
      bufferHandle(b.entry).setText('bbb edited');
      await waitFor(() => a.entry.dirty && b.entry.dirty);
      expect(h.store.dirtyEntries()).toHaveLength(2);

      await expect(h.store.saveAllDirty()).resolves.toBe(true);
      expect(h.store.dirtyEntries()).toHaveLength(0);

      bufferHandle(a.entry).setText('aaa again');
      await waitFor(() => a.entry.dirty);
      h.store.discardAllDirty();
      expect(bufferHandle(a.entry).getText()).toBe('aaa edited');
      expect(h.store.dirtyEntries()).toHaveLength(0);
    });
  });
});
