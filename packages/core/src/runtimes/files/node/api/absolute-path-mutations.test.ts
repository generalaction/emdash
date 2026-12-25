import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { client, connect, memoryTransportPair, serve } from '@emdash/wire/rpc';
import { afterEach, describe, expect, it } from 'vitest';
import { filesContract, listingEntryName } from '#runtimes/files/api';
import { FilesRuntime, type FilesRuntimeOptions } from '#runtimes/files/node/files-runtime';
import { relativePath, runtimeRoot } from '#runtimes/files/node/testing/paths';
import type { IWatchService, WatchEvent, WatchOptions } from '#services/fs-watch/api';
import { createFilesController } from './controller';

const roots: string[] = [];
const NAMES_FOLD_CASE = await namesFoldCase();

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('files runtime fs mutations', () => {
  it('creates files and directories at absolute paths', async () => {
    const dir = await makeDir();
    const { connection, dispose } = await makeRuntime();

    try {
      await expect(
        connection.api.fs.createDirectory({
          path: runtimeRoot(path.join(dir, 'made-dir')),
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(stat(path.join(dir, 'made-dir'))).resolves.toMatchObject({});

      await expect(
        connection.api.fs.createFile({ path: runtimeRoot(path.join(dir, 'made.txt')) })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(readFile(path.join(dir, 'made.txt'), 'utf8')).resolves.toBe('');
      await expect(
        connection.api.fs.createFile({ path: runtimeRoot(path.join(dir, 'made.txt')) })
      ).resolves.toMatchObject({ success: false, error: { type: 'already-exists' } });
    } finally {
      await dispose();
    }
  });

  it('deletes files and directories at absolute paths', async () => {
    const dir = await makeDir();
    await writeFile(path.join(dir, 'doomed.txt'), 'bye\n');
    await mkdir(path.join(dir, 'nested/deep'), { recursive: true });
    const { connection, dispose } = await makeRuntime();

    try {
      await expect(
        connection.api.fs.delete({ path: runtimeRoot(path.join(dir, 'doomed.txt')) })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(stat(path.join(dir, 'doomed.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

      await expect(
        connection.api.fs.delete({
          path: runtimeRoot(path.join(dir, 'nested')),
          recursive: true,
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(stat(path.join(dir, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await dispose();
    }
  });

  it('renames, moves, and copies between absolute paths', async () => {
    const dir = await makeDir();
    await writeFile(path.join(dir, 'from.txt'), 'payload\n');
    await mkdir(path.join(dir, 'target'));
    const { connection, dispose } = await makeRuntime();

    try {
      await expect(
        connection.api.fs.rename({
          from: runtimeRoot(path.join(dir, 'from.txt')),
          to: runtimeRoot(path.join(dir, 'renamed.txt')),
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(readFile(path.join(dir, 'renamed.txt'), 'utf8')).resolves.toBe('payload\n');

      // Rename never changes the parent; that is what move is for.
      await expect(
        connection.api.fs.rename({
          from: runtimeRoot(path.join(dir, 'renamed.txt')),
          to: runtimeRoot(path.join(dir, 'target', 'renamed.txt')),
        })
      ).resolves.toMatchObject({ success: false, error: { type: 'invalid-path' } });

      await expect(
        connection.api.fs.move({
          from: runtimeRoot(path.join(dir, 'renamed.txt')),
          to: runtimeRoot(path.join(dir, 'target', 'moved.txt')),
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(stat(path.join(dir, 'renamed.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(path.join(dir, 'target', 'moved.txt'), 'utf8')).resolves.toBe(
        'payload\n'
      );

      await expect(
        connection.api.fs.copy({
          from: runtimeRoot(path.join(dir, 'target', 'moved.txt')),
          to: runtimeRoot(path.join(dir, 'copied.txt')),
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(readFile(path.join(dir, 'target', 'moved.txt'), 'utf8')).resolves.toBe(
        'payload\n'
      );
      await expect(readFile(path.join(dir, 'copied.txt'), 'utf8')).resolves.toBe('payload\n');
      await expect(
        connection.api.fs.copy({
          from: runtimeRoot(path.join(dir, 'target', 'moved.txt')),
          to: runtimeRoot(path.join(dir, 'copied.txt')),
        })
      ).resolves.toMatchObject({ success: false, error: { type: 'already-exists' } });
    } finally {
      await dispose();
    }
  });

  it('concurrent moves to one destination do not overwrite', async () => {
    const dir = await makeDir();
    await writeFile(path.join(dir, 'first.txt'), 'first\n');
    await writeFile(path.join(dir, 'second.txt'), 'second\n');
    const { connection, dispose } = await makeRuntime();

    try {
      const [first, second] = await Promise.all([
        connection.api.fs.move({
          from: runtimeRoot(path.join(dir, 'first.txt')),
          to: runtimeRoot(path.join(dir, 'destination.txt')),
        }),
        connection.api.fs.move({
          from: runtimeRoot(path.join(dir, 'second.txt')),
          to: runtimeRoot(path.join(dir, 'destination.txt')),
        }),
      ]);

      expect([first, second].filter((result) => result.success)).toHaveLength(1);
      const failures = [first, second].filter((result) => !result.success);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({ success: false, error: { type: 'already-exists' } });
      const survivingData = await Promise.all([
        readFile(path.join(dir, 'first.txt'), 'utf8').catch(() => null),
        readFile(path.join(dir, 'second.txt'), 'utf8').catch(() => null),
        readFile(path.join(dir, 'destination.txt'), 'utf8'),
      ]);
      expect(survivingData.filter((value): value is string => value !== null).sort()).toEqual([
        'first\n',
        'second\n',
      ]);
    } finally {
      await dispose();
    }
  });

  it('orders concurrent moves with Unicode-equivalent paths without deadlocking', async () => {
    const dir = await makeDir();
    const composed = path.join(dir, 'café.txt');
    const decomposed = path.join(dir, 'cafe\u0301.txt');
    await writeFile(composed, 'composed\n');
    await writeFile(decomposed, 'decomposed\n');
    const { connection, dispose } = await makeRuntime();

    try {
      const moves = Array.from({ length: 6 }, (_, index) =>
        connection.api.fs.move(
          index % 2 === 0
            ? { from: runtimeRoot(composed), to: runtimeRoot(decomposed) }
            : { from: runtimeRoot(decomposed), to: runtimeRoot(composed) }
        )
      );
      const results = await settlesWithin(Promise.all(moves), 1_000);

      expect(results).toHaveLength(6);
      expect(results.every((result) => !result.success)).toBe(true);
      expect(
        results.every((result) => !result.success && result.error.type === 'already-exists')
      ).toBe(true);
    } finally {
      await dispose();
    }
  });

  it.skipIf(!NAMES_FOLD_CASE)('renames when only the letter case changes', async () => {
    const dir = await makeDir();
    await writeFile(path.join(dir, 'Readme.md'), 'hello\n');
    await writeFile(path.join(dir, 'notes.md'), 'notes\n');
    const { connection, dispose } = await makeRuntime({ watcher: new SilentWatcher() });
    const key = { root: runtimeRoot(dir), path: relativePath('') };
    const listed = async () => {
      const listing = (await connection.api.listing.state(key, 'listing').snapshot()).data;
      if (listing.status !== 'ready') return [];
      return Object.keys(listing.entries).map(listingEntryName).sort();
    };

    try {
      expect(await listed()).toEqual(['Readme.md', 'notes.md']);
      await expect(
        connection.api.fs.rename({
          from: runtimeRoot(path.join(dir, 'Readme.md')),
          to: runtimeRoot(path.join(dir, 'README.md')),
        })
      ).resolves.toEqual({ success: true, data: undefined });
      expect((await readdir(dir)).sort()).toEqual(['README.md', 'notes.md']);
      expect(await listed()).toEqual(['README.md', 'notes.md']);

      // A different file that only matches by case is still not replaced.
      await expect(
        connection.api.fs.rename({
          from: runtimeRoot(path.join(dir, 'notes.md')),
          to: runtimeRoot(path.join(dir, 'readme.md')),
        })
      ).resolves.toMatchObject({ success: false, error: { type: 'already-exists' } });
      await expect(readFile(path.join(dir, 'README.md'), 'utf8')).resolves.toBe('hello\n');
    } finally {
      await dispose();
    }
  });

  it.skipIf(NAMES_FOLD_CASE)(
    'does not rename onto a hard link that differs only by case',
    async () => {
      const dir = await makeDir();
      await writeFile(path.join(dir, 'a.txt'), 'shared\n');
      await link(path.join(dir, 'a.txt'), path.join(dir, 'A.txt'));
      const { connection, dispose } = await makeRuntime();

      try {
        await expect(
          connection.api.fs.rename({
            from: runtimeRoot(path.join(dir, 'a.txt')),
            to: runtimeRoot(path.join(dir, 'A.txt')),
          })
        ).resolves.toMatchObject({ success: false, error: { type: 'already-exists' } });
        expect((await readdir(dir)).sort()).toEqual(['A.txt', 'a.txt']);
      } finally {
        await dispose();
      }
    }
  );

  it('writes whole files with etag preconditions preserved', async () => {
    const dir = await makeDir();
    await writeFile(path.join(dir, 'guarded.txt'), 'original\n');
    const { connection, dispose } = await makeRuntime();

    try {
      const key = { path: runtimeRoot(path.join(dir, 'guarded.txt')) };
      const read = await connection.api.fs.readText(key);
      expect(read.success).toBe(true);
      if (!read.success) throw new Error('Expected readText to succeed');
      const etag = read.data.etag;
      if (!etag) throw new Error('A whole-file read carries an ETag');

      await expect(
        connection.api.fs.writeFile({
          ...key,
          content: 'updated\n',
          precondition: { kind: 'etag', etag },
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(readFile(path.join(dir, 'guarded.txt'), 'utf8')).resolves.toBe('updated\n');

      await expect(
        connection.api.fs.writeFile({
          ...key,
          content: 'stale write\n',
          precondition: { kind: 'etag', etag },
        })
      ).resolves.toMatchObject({ success: false, error: { type: 'etag-mismatch' } });
      await expect(readFile(path.join(dir, 'guarded.txt'), 'utf8')).resolves.toBe('updated\n');

      await expect(
        connection.api.fs.writeFile({
          ...key,
          content: 'forced\n',
          precondition: { kind: 'overwrite' },
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(readFile(path.join(dir, 'guarded.txt'), 'utf8')).resolves.toBe('forced\n');
    } finally {
      await dispose();
    }
  });

  it('uploads bytes to an absolute path', async () => {
    const dir = await makeDir();
    const { connection, dispose } = await makeRuntime();

    try {
      const target = runtimeRoot(path.join(dir, 'uploaded.bin'));
      const bytes = Buffer.from('hi');
      const upload = await connection.api.fs.upload(
        { path: target },
        {
          name: 'uploaded.bin',
          mimeType: 'text/plain',
          size: bytes.byteLength,
          source: chunks(bytes),
        }
      );
      expect(upload).toEqual({ success: true, data: { bytesWritten: 2 } });
      await expect(readFile(path.join(dir, 'uploaded.bin'), 'utf8')).resolves.toBe('hi');

      await expect(
        connection.api.fs.upload(
          { path: target },
          {
            name: 'uploaded.bin',
            mimeType: 'text/plain',
            size: 1,
            source: chunks(Buffer.from('x')),
          }
        )
      ).resolves.toMatchObject({ success: false, error: { type: 'already-exists' } });
    } finally {
      await dispose();
    }
  });

  it('mutates external directory contents but deletes only the symlink entry', async () => {
    const workspace = await makeDir();
    const outside = await makeDir();
    const outsideFile = path.join(outside, 'existing.txt');
    await writeFile(outsideFile, 'keep\n');
    try {
      await symlink(outside, path.join(workspace, 'linked'), 'dir');
    } catch {
      return;
    }
    const { connection, dispose } = await makeRuntime();
    const linkedPath = (name: string) => runtimeRoot(path.join(workspace, 'linked', name));

    try {
      await expect(
        connection.api.fs.createFile({
          path: linkedPath('created.txt'),
        })
      ).resolves.toMatchObject({ success: true });
      await expect(
        connection.api.fs.writeFile({
          path: linkedPath('existing.txt'),
          content: 'changed\n',
          precondition: { kind: 'overwrite' },
        })
      ).resolves.toMatchObject({ success: true });
      await expect(readFile(outsideFile, 'utf8')).resolves.toBe('changed\n');
      await expect(
        connection.api.fs.createDirectory({ path: linkedPath('folder') })
      ).resolves.toMatchObject({ success: true });
      await expect(
        connection.api.fs.rename({ from: linkedPath('created.txt'), to: linkedPath('renamed.txt') })
      ).resolves.toMatchObject({ success: true });
      await expect(
        connection.api.fs.move({
          from: linkedPath('renamed.txt'),
          to: linkedPath('folder/moved.txt'),
        })
      ).resolves.toMatchObject({ success: true });
      const copied = path.join(workspace, 'copied.txt');
      await expect(
        connection.api.fs.copy({ from: linkedPath('existing.txt'), to: runtimeRoot(copied) })
      ).resolves.toMatchObject({ success: true });
      await expect(readFile(copied, 'utf8')).resolves.toBe('changed\n');
      await expect(
        connection.api.fs.delete({
          path: linkedPath('folder/moved.txt'),
        })
      ).resolves.toMatchObject({ success: true });

      await expect(stat(path.join(outside, 'folder/moved.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // Removing the workspace entry itself is safe: it removes the link, not its target.
      await expect(
        connection.api.fs.delete({
          path: runtimeRoot(path.join(workspace, 'linked')),
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(readFile(outsideFile, 'utf8')).resolves.toBe('changed\n');
    } finally {
      await dispose();
    }
  });

  // Spec §3.4: the runtime reflects its own stateless mutations into affected
  // folder listings at ack time. The watcher here is a stub that never emits,
  // so every listing update observed after a mutation ack must come from the
  // synchronous republish path.
  it('reflects fs mutations into listed folders at ack time without the watcher', async () => {
    const dir = await makeDir();
    await mkdir(path.join(dir, 'src'));
    await writeFile(path.join(dir, 'src/kept.ts'), 'kept\n');
    await writeFile(path.join(dir, 'src/doomed.ts'), 'doomed\n');
    const { connection, dispose } = await makeRuntime({ watcher: new SilentWatcher() });
    const key = { root: runtimeRoot(dir), path: relativePath('src') };
    const entries = async () => {
      const listing = (await connection.api.listing.state(key, 'listing').snapshot()).data;
      if (listing.status !== 'ready') return {};
      return Object.fromEntries(
        Object.entries(listing.entries).map(([name, entry]) => [listingEntryName(name), entry])
      );
    };

    try {
      expect(await entries()).toMatchObject({
        'kept.ts': { kind: 'file' },
        'doomed.ts': { kind: 'file' },
      });

      await expect(
        connection.api.fs.delete({ path: runtimeRoot(path.join(dir, 'src/doomed.ts')) })
      ).resolves.toEqual({ success: true, data: undefined });
      expect((await entries())['doomed.ts']).toBeUndefined();

      await expect(
        connection.api.fs.createFile({ path: runtimeRoot(path.join(dir, 'src/fresh.ts')) })
      ).resolves.toEqual({ success: true, data: undefined });
      expect(await entries()).toMatchObject({ 'fresh.ts': { kind: 'file' } });

      await expect(
        connection.api.fs.rename({
          from: runtimeRoot(path.join(dir, 'src/kept.ts')),
          to: runtimeRoot(path.join(dir, 'src/kept-renamed.ts')),
        })
      ).resolves.toEqual({ success: true, data: undefined });
      const afterRename = await entries();
      expect(afterRename['kept.ts']).toBeUndefined();
      expect(afterRename['kept-renamed.ts']).toMatchObject({ kind: 'file' });
    } finally {
      await dispose();
    }
  });
});

async function* chunks(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

async function makeRuntime(options: FilesRuntimeOptions = {}) {
  const runtime = new FilesRuntime({
    watcher: options.watcher ?? new SilentWatcher(),
    idleTtlMs: 10_000,
    ...options,
  });
  const pair = memoryTransportPair();
  const controller = createFilesController(runtime);
  const stop = serve(pair.right, controller);
  return {
    connection: { api: client(filesContract, connect(pair.left)) },
    dispose: async () => {
      stop();
      controller.dispose?.();
      await runtime.dispose();
    },
  };
}

async function makeDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-files-mutations-')));
  roots.push(dir);
  return dir;
}

async function settlesWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Operation did not settle within ${timeoutMs}ms`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Accepts watch registrations but never reports any filesystem events. */
class SilentWatcher implements IWatchService {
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

  async dispose(): Promise<void> {
    this.entries.clear();
  }
}

/** Whether this file system treats names that differ only by case as one name. */
async function namesFoldCase(): Promise<boolean> {
  const probe = await mkdtemp(path.join(tmpdir(), 'emdash-files-case-'));
  try {
    await writeFile(path.join(probe, 'A'), '');
    return await lstat(path.join(probe, 'a')).then(
      () => true,
      () => false
    );
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}
