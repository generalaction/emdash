import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { ok } from '@emdash/shared';
import { waitFor } from '@emdash/shared/testing';
import { createLiveJobReplicaCache } from '@emdash/wire/live';
import {
  client,
  connect,
  memoryTransportPair,
  serve,
  streamTransport,
  type LiveUpdate,
} from '@emdash/wire/rpc';
import { afterEach, describe, expect, it } from 'vitest';
import { createPathProfile } from '#primitives/path/api';
import { filesContract, listingEntry, type FolderListing } from '#runtimes/files/api';
import { FilesRuntime } from '#runtimes/files/node/files-runtime';
import { relativePath, runtimeRoot } from '#runtimes/files/node/testing/paths';
import type { IWatchService, WatchEvent, WatchOptions } from '#services/fs-watch/api';
import { createFilesController } from './controller';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('createFilesController', () => {
  it('serves filesystem, listing, content, mutation, and download behavior through Wire', async () => {
    const root = await makeRoot();
    const rootRef = runtimeRoot(root);
    await mkdir(path.join(root, 'src/foo'), { recursive: true });
    await writeFile(path.join(root, 'src/foo/bar.ts'), 'before\n');
    const watcher = new ManualWatcher();
    const runtime = new FilesRuntime({ watcher, idleTtlMs: 10_000 });
    const connection = makeClient(runtime);
    const listingKey = (folder: string) => ({ root: rootRef, path: relativePath(folder) });
    const readyEntries = (listing: FolderListing) =>
      listing.status === 'ready' ? listing.entries : {};
    let detachListing: (() => void) | undefined;

    try {
      await expect(connection.api.getHomeDir()).resolves.toEqual({
        path: runtimeRoot(await realpath(homedir())),
        profile: createPathProfile({ style: path.sep === '\\' ? 'win32' : 'posix' }),
      });
      await expect(
        connection.api.listing.state(listingKey(''), 'listing').snapshot()
      ).resolves.toMatchObject({
        data: { status: 'ready', entries: { '/src': { kind: 'directory' } } },
      });
      const refreshed = await connection.api.listing.mutate('refresh', {
        key: listingKey(''),
        input: undefined,
      });
      expect(refreshed).toMatchObject({ success: true });
      if (refreshed.success) {
        expect(refreshed.data.cursors).toEqual([
          {
            model: filesContract.listing.states.listing.id,
            key: listingKey(''),
            cursor: expect.objectContaining({ generation: expect.any(Number) }),
          },
        ]);
      }

      const listingState = connection.api.listing.state(listingKey('src/foo'), 'listing');
      await expect(listingState.snapshot()).resolves.toMatchObject({
        data: { status: 'ready', entries: { '/bar.ts': { kind: 'file' } } },
      });
      const listingUpdates: LiveUpdate[] = [];
      detachListing = await listingState.attach((update) => listingUpdates.push(update));
      await expect(
        connection.api.content
          .state({ path: runtimeRoot(path.join(root, 'src/foo/bar.ts')) }, 'content')
          .snapshot()
      ).resolves.toMatchObject({ data: { kind: 'text', content: 'before\n' } });

      await expect(
        connection.api.fs.rename({
          from: runtimeRoot(path.join(root, 'src/foo/bar.ts')),
          to: runtimeRoot(path.join(root, 'src/foo/baar.ts')),
        })
      ).resolves.toMatchObject({ success: true });
      await waitFor(async () => {
        const entries = readyEntries((await listingState.snapshot()).data);
        return (
          listingEntry(entries, 'bar.ts') === undefined &&
          listingEntry(entries, 'baar.ts')?.kind === 'file'
        );
      });
      expect(listingUpdates).toContainEqual(
        expect.objectContaining({
          delta: expect.arrayContaining([
            expect.objectContaining({ path: ['entries', '/bar.ts'] }),
          ]),
        })
      );
      expect(
        listingUpdates.every(
          (update) =>
            Array.isArray(update.delta) &&
            !update.delta.some((patch) => Array.isArray(patch.path) && patch.path.length === 0)
        )
      ).toBe(true);
      await expect(
        connection.api.content
          .state({ path: runtimeRoot(path.join(root, 'src/foo/bar.ts')) }, 'content')
          .snapshot()
      ).resolves.toMatchObject({ data: { kind: 'unavailable', code: 'not-found' } });

      // Content sessions watch the file's parent directory, so external edits
      // are observed there rather than through the listing root's watch.
      await writeFile(path.join(root, 'src/foo/baar.ts'), 'external\n');
      watcher.emit(path.join(root, 'src/foo'), [
        { kind: 'update', path: path.join(root, 'src/foo/baar.ts') },
      ]);
      await waitFor(async () => {
        const snapshot = await connection.api.content
          .state({ path: runtimeRoot(path.join(root, 'src/foo/baar.ts')) }, 'content')
          .snapshot();
        return snapshot.data.kind === 'text' && snapshot.data.content === 'external\n';
      });

      const contentKey = { path: runtimeRoot(path.join(root, 'src/foo/baar.ts')) };
      const beforeSave = await connection.api.content.state(contentKey, 'content').snapshot();
      expect(beforeSave.data.kind).toBe('text');
      if (beforeSave.data.kind !== 'text') throw new Error('Expected text content');
      await expect(
        connection.api.content.mutate('write', {
          key: contentKey,
          input: {
            content: 'saved\n',
            precondition: { kind: 'etag', etag: beforeSave.data.etag },
          },
        })
      ).resolves.toMatchObject({ success: true });
      await expect(
        connection.api.content.state(contentKey, 'content').snapshot()
      ).resolves.toMatchObject({
        data: { kind: 'text', content: 'saved\n', etag: expect.stringMatching(/^sha256:/u) },
      });

      await writeFile(path.join(root, 'src/foo/baar.ts'), 'newer external\n');
      watcher.emit(path.join(root, 'src/foo'), [
        { kind: 'update', path: path.join(root, 'src/foo/baar.ts') },
      ]);
      await waitFor(async () => {
        const snapshot = await connection.api.content.state(contentKey, 'content').snapshot();
        return snapshot.data.kind === 'text' && snapshot.data.content === 'newer external\n';
      });
      await expect(
        connection.api.content.mutate('write', {
          key: contentKey,
          input: {
            content: 'must not overwrite\n',
            precondition: { kind: 'etag', etag: beforeSave.data.etag },
          },
        })
      ).resolves.toMatchObject({ success: false, error: { type: 'etag-mismatch' } });

      // A live not-found content session recovers when an fs mutation makes
      // the file appear (ack-time republish, no watcher event involved).
      await mkdir(path.join(root, 'incoming/nested'), { recursive: true });
      await writeFile(path.join(root, 'incoming/nested/arrived.txt'), 'arrived');
      const arrivedKey = { path: runtimeRoot(path.join(root, 'arrived.txt')) };
      await expect(
        connection.api.content.state(arrivedKey, 'content').snapshot()
      ).resolves.toMatchObject({ data: { kind: 'unavailable', code: 'not-found' } });
      await expect(
        connection.api.fs.move({
          from: runtimeRoot(path.join(root, 'incoming/nested/arrived.txt')),
          to: runtimeRoot(path.join(root, 'arrived.txt')),
        })
      ).resolves.toMatchObject({ success: true });
      await waitFor(async () => {
        const snapshot = await connection.api.content.state(arrivedKey, 'content').snapshot();
        return snapshot.data.kind === 'text' && snapshot.data.content === 'arrived';
      });

      const download = await connection.api.fs.readBytes({
        path: runtimeRoot(path.join(root, 'src/foo/baar.ts')),
      });
      expect(download.success).toBe(true);
      if (download.success) {
        expect(download.data.meta).toMatchObject({ name: 'baar.ts', truncated: false });
        expect(Buffer.from(await download.data.bytes()).toString('utf8')).toBe('newer external\n');
      }
    } finally {
      detachListing?.();
      connection.dispose();
      await runtime.dispose();
    }
  });

  it('keeps the byte order mark of a file across content writes', async () => {
    const root = await makeRoot();
    const markedPath = path.join(root, 'marked.ps1');
    const plainPath = path.join(root, 'plain.ps1');
    await writeFile(markedPath, '\uFEFFWrite-Host "Zürich"\r\n');
    await writeFile(plainPath, 'Write-Host "Zürich"\r\n');
    const runtime = new FilesRuntime({ watcher: new ManualWatcher(), idleTtlMs: 10_000 });
    const connection = makeClient(runtime);
    const save = async (filePath: string, content: string, overwrite = false) => {
      const key = { path: runtimeRoot(filePath) };
      const { data } = await connection.api.content.state(key, 'content').snapshot();
      if (data.kind !== 'text') throw new Error('Expected text content');
      const precondition = overwrite
        ? ({ kind: 'overwrite' } as const)
        : ({ kind: 'etag', etag: data.etag } as const);
      await expect(
        connection.api.content.mutate('write', { key, input: { content, precondition } })
      ).resolves.toMatchObject({ success: true });
      return readFile(filePath, 'utf8');
    };

    try {
      await expect(save(markedPath, 'first\r\n')).resolves.toBe('\uFEFFfirst\r\n');
      await expect(save(markedPath, 'second\r\n')).resolves.toBe('\uFEFFsecond\r\n');
      await expect(save(markedPath, 'third\r\n', true)).resolves.toBe('\uFEFFthird\r\n');
      await expect(save(markedPath, '\uFEFFfourth\r\n')).resolves.toBe('\uFEFFfourth\r\n');
      await expect(save(plainPath, 'first\r\n')).resolves.toBe('first\r\n');
    } finally {
      connection.dispose();
      await runtime.dispose();
    }
  });

  it('reads an outside-parent symlink and deletes only the link itself', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    const outsideFile = path.join(outside, 'outside.txt');
    await writeFile(outsideFile, 'keep');
    try {
      await symlink(outsideFile, path.join(root, 'outside-link'), 'file');
    } catch {
      return;
    }
    const runtime = new FilesRuntime({ watcher: new ManualWatcher() });
    const connection = makeClient(runtime);

    try {
      await expect(
        connection.api.fs.readText({ path: runtimeRoot(path.join(root, 'outside-link')) })
      ).resolves.toMatchObject({ success: true, data: { content: 'keep' } });
      await expect(
        connection.api.fs.delete({ path: runtimeRoot(path.join(root, 'outside-link')) })
      ).resolves.toMatchObject({ success: true });
      await expect(readFile(outsideFile, 'utf8')).resolves.toBe('keep');
    } finally {
      connection.dispose();
      await runtime.dispose();
    }
  });

  it('rereads every listed folder when the watcher asks for a resync', async () => {
    const root = await makeRoot();
    await mkdir(path.join(root, 'src/nested'), { recursive: true });
    await writeFile(path.join(root, 'src/nested/file.ts'), 'one');
    const watcher = new ManualWatcher();
    const runtime = new FilesRuntime({ watcher, idleTtlMs: 10_000 });
    const connection = makeClient(runtime);
    const nested = connection.api.listing.state(
      { root: runtimeRoot(root), path: relativePath('src/nested') },
      'listing'
    );
    const detach = await nested.attach(() => {});

    try {
      await expect(nested.snapshot()).resolves.toMatchObject({
        data: { status: 'ready', entries: { '/file.ts': { kind: 'file' } } },
      });
      await rm(path.join(root, 'src/nested/file.ts'));
      await writeFile(path.join(root, 'src/nested/new.ts'), 'two');
      watcher.resync(root);
      await waitFor(async () => {
        const listing = (await nested.snapshot()).data;
        return listing.status === 'ready' && Object.keys(listing.entries).join() === '/new.ts';
      });
    } finally {
      detach();
      connection.dispose();
      await runtime.dispose();
    }
  });

  it('rereads a listed folder link when its target changes', async () => {
    const root = await makeRoot();
    const rootRef = runtimeRoot(root);
    await mkdir(path.join(root, 'first'));
    await mkdir(path.join(root, 'second'));
    await writeFile(path.join(root, 'first/a.txt'), 'a');
    await writeFile(path.join(root, 'second/b.txt'), 'b');
    try {
      await symlink('first', path.join(root, 'linked'), 'dir');
    } catch {
      return;
    }
    const watcher = new ManualWatcher();
    const runtime = new FilesRuntime({ watcher, idleTtlMs: 10_000 });
    const connection = makeClient(runtime);
    const top = connection.api.listing.state({ root: rootRef, path: relativePath('') }, 'listing');
    const linked = connection.api.listing.state(
      { root: rootRef, path: relativePath('linked') },
      'listing'
    );
    const detachTop = await top.attach(() => {});
    const detachLinked = await linked.attach(() => {});

    try {
      await expect(linked.snapshot()).resolves.toMatchObject({
        data: { status: 'ready', entries: { '/a.txt': { kind: 'file' } } },
      });

      await rm(path.join(root, 'linked'));
      await symlink('second', path.join(root, 'linked'), 'dir');
      watcher.emit(root, [{ kind: 'update', path: path.join(root, 'linked') }]);

      await waitFor(async () => {
        const listing = (await linked.snapshot()).data;
        return listing.status === 'ready' && Object.keys(listing.entries).join() === '/b.txt';
      });
    } finally {
      detachTop();
      detachLinked();
      connection.dispose();
      await runtime.dispose();
    }
  });

  it('lists a directory once with sizes and repository detection', async () => {
    const root = await makeRoot();
    await mkdir(path.join(root, 'project/.git'), { recursive: true });
    await mkdir(path.join(root, 'plain'));
    await writeFile(path.join(root, 'notes.md'), 'hello');
    const runtime = new FilesRuntime({ watcher: new ManualWatcher() });
    const connection = makeClient(runtime);

    try {
      const listed = await connection.api.fs.listDirectory({ path: runtimeRoot(root) });
      expect(listed.success).toBe(true);
      if (!listed.success) return;
      const byName = Object.fromEntries(listed.data.entries.map((entry) => [entry.name, entry]));
      expect(byName.project).toMatchObject({ kind: 'directory', isRepository: true });
      expect(byName.plain).toMatchObject({ kind: 'directory', isRepository: false });
      expect(byName['notes.md']).toMatchObject({ kind: 'file', size: 5, isRepository: false });
      await expect(
        connection.api.fs.listDirectory({ path: runtimeRoot(path.join(root, 'missing')) })
      ).resolves.toMatchObject({ success: false, error: { type: 'not-found' } });
    } finally {
      connection.dispose();
      await runtime.dispose();
    }
  });

  it('runs enumeration as a cancellable Wire job with directory-relative paths', async () => {
    const root = await makeRoot();
    await mkdir(path.join(root, 'src/nested'), { recursive: true });
    await writeFile(path.join(root, 'src/a.ts'), 'a');
    await writeFile(path.join(root, 'src/nested/b.ts'), 'b');
    await writeFile(path.join(root, 'src/nested/c.txt'), 'c');
    const runtime = new FilesRuntime({ watcher: new ManualWatcher() });
    const connection = makeClient(runtime);
    const enumerateJobs = createLiveJobReplicaCache(
      filesContract.fs.enumerate,
      connection.api.fs.enumerate
    );

    try {
      const enumerationLease = await enumerateJobs.start({
        path: runtimeRoot(path.join(root, 'src')),
      });
      const enumeration = await enumerationLease.ready();
      await expect(enumeration.result).resolves.toEqual({
        paths: ['a.ts', 'nested/b.ts', 'nested/c.txt'],
      });
      await enumerationLease.release();
    } finally {
      await enumerateJobs.dispose();
      connection.dispose();
      await runtime.dispose();
    }
  });

  it('round-trips JSON-safe state and raw downloads through stream transport', async () => {
    const root = await makeRoot();
    await writeFile(path.join(root, 'stream.txt'), 'stream\r\n');
    const runtime = new FilesRuntime({ watcher: new ManualWatcher() });
    const connection = makeStreamClient(runtime);

    try {
      const metadata = await connection.api.fs.stat({
        path: runtimeRoot(path.join(root, 'stream.txt')),
      });
      expect(metadata).toMatchObject({
        success: true,
        data: { path: 'stream.txt', type: 'file' },
      });
      if (metadata.success) {
        expect(metadata.data.mtimeMs).toBeTypeOf('number');
        expect(metadata.data.ctimeMs).toBeTypeOf('number');
      }

      await expect(
        connection.api.content
          .state({ path: runtimeRoot(path.join(root, 'stream.txt')) }, 'content')
          .snapshot()
      ).resolves.toMatchObject({ data: { kind: 'text', eol: 'crlf', content: 'stream\r\n' } });

      const download = await connection.api.fs.readBytes({
        path: runtimeRoot(path.join(root, 'stream.txt')),
      });
      expect(download.success).toBe(true);
      if (download.success) {
        expect(Buffer.from(await download.data.bytes()).toString('utf8')).toBe('stream\r\n');
      }

      const uploadBytes = Buffer.from('uploaded through Wire\n');
      await expect(
        connection.api.fs.upload(
          { path: runtimeRoot(path.join(root, 'uploaded.txt')) },
          {
            name: 'uploaded.txt',
            mimeType: 'text/plain',
            size: uploadBytes.byteLength,
            source: chunks(uploadBytes),
          }
        )
      ).resolves.toEqual({ success: true, data: { bytesWritten: uploadBytes.byteLength } });
      await expect(readFile(path.join(root, 'uploaded.txt'), 'utf8')).resolves.toBe(
        'uploaded through Wire\n'
      );
    } finally {
      connection.dispose();
      await runtime.dispose();
    }
  });
});

async function* chunks(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

function makeClient(runtime: FilesRuntime) {
  const pair = memoryTransportPair();
  const controller = createFilesController(runtime);
  const stop = serve(pair.right, controller);
  return {
    api: client(filesContract, connect(pair.left)),
    dispose: () => {
      stop();
      controller.dispose?.();
    },
  };
}

function makeStreamClient(runtime: FilesRuntime) {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const clientTransport = streamTransport(serverToClient, clientToServer);
  const serverTransport = streamTransport(clientToServer, serverToClient);
  const controller = createFilesController(runtime);
  const stop = serve(serverTransport, controller);
  return {
    api: client(filesContract, connect(clientTransport)),
    dispose: () => {
      stop();
      controller.dispose?.();
      clientTransport.close?.();
      serverTransport.close?.();
      clientToServer.destroy();
      serverToClient.destroy();
    },
  };
}

async function makeRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-files-runtime-')));
  roots.push(root);
  return root;
}

class ManualWatcher implements IWatchService {
  private readonly entries = new Map<
    string,
    { onEvents: (events: WatchEvent[]) => void; options: WatchOptions }
  >();

  watch(root: string, onEvents: (events: WatchEvent[]) => void, options: WatchOptions = {}) {
    this.entries.set(root, { onEvents, options });
    return {
      ready: async () => ok(undefined),
      release: async () => {
        this.entries.delete(root);
      },
    };
  }

  emit(root: string, events: WatchEvent[]): void {
    this.entries.get(root)?.onEvents(events);
  }

  resync(root: string): void {
    this.entries.get(root)?.options.onResync?.();
  }

  async dispose(): Promise<void> {
    this.entries.clear();
  }
}
