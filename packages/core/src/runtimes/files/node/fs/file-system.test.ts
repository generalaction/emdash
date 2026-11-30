import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { FilesRuntime } from '#runtimes/files/node/files-runtime';
import { runtimeRoot } from '#runtimes/files/node/testing/paths';
import type { IWatchService } from '#services/fs-watch/api';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('FileSystemRuntime', () => {
  it('applies mutation overwrite and deletion rules', async () => {
    const root = await makeRoot();
    const runtime = new FilesRuntime({ watcher: noopWatcher(), idleTtlMs: 0 });

    try {
      await expect(
        runtime.fs.createDirectory({ path: runtimeRoot(path.join(root, 'source')) })
      ).resolves.toMatchObject({ success: true });
      await writeFile(path.join(root, 'source/file.txt'), 'one');
      await expect(
        runtime.fs.writeFile({
          path: runtimeRoot(path.join(root, 'source/file.txt')),
          content: Buffer.from('two').toString('base64'),
          encoding: 'base64',
          precondition: { kind: 'overwrite' },
        })
      ).resolves.toMatchObject({ success: true });
      await expect(readFile(path.join(root, 'source/file.txt'), 'utf8')).resolves.toBe('two');

      await expect(
        runtime.fs.delete({ path: runtimeRoot(path.join(root, 'source')) })
      ).resolves.toMatchObject({ success: false, error: { type: 'io' } });
      await expect(
        runtime.fs.delete({ path: runtimeRoot(path.join(root, 'source')), recursive: true })
      ).resolves.toMatchObject({ success: true });
    } finally {
      await runtime.dispose();
    }
  });

  it('deletes a symlink itself without following it to the target', async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    await mkdir(path.join(outside, 'nested'));
    const outsideFile = path.join(outside, 'nested/outside.txt');
    await writeFile(outsideFile, 'keep');
    try {
      await symlink(outside, path.join(root, 'linked'), 'dir');
    } catch {
      return;
    }
    const runtime = new FilesRuntime({ watcher: noopWatcher(), idleTtlMs: 0 });

    try {
      await expect(
        runtime.fs.delete({ path: runtimeRoot(path.join(root, 'linked')) })
      ).resolves.toMatchObject({ success: true });
      await expect(readFile(outsideFile, 'utf8')).resolves.toBe('keep');
    } finally {
      await runtime.dispose();
    }
  });

  it('reads binary files as a flag without content', async () => {
    const root = await makeRoot();
    const binary = Buffer.alloc(3 * 1024 * 1024, 0x41);
    binary[5] = 0;
    await writeFile(path.join(root, 'data.bin'), binary);
    const runtime = new FilesRuntime({ watcher: noopWatcher(), idleTtlMs: 0 });

    try {
      const read = await runtime.fs.readText({
        path: runtimeRoot(path.join(root, 'data.bin')),
        options: { maxBytes: 2 * 1024 * 1024 },
      });
      expect(read).toEqual(
        ok({
          content: '',
          binary: true,
          truncated: true,
          totalSize: binary.length,
        })
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('treats NULs after a UTF-8 BOM as binary', async () => {
    const root = await makeRoot();
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.alloc(1024, 0)]);
    await writeFile(path.join(root, 'bom.bin'), bytes);
    await writeFile(
      path.join(root, 'bom.txt'),
      Buffer.concat([bytes.subarray(0, 3), Buffer.from('text\n')])
    );
    const runtime = new FilesRuntime({ watcher: noopWatcher(), idleTtlMs: 0 });

    try {
      const binary = await runtime.fs.readText({ path: runtimeRoot(path.join(root, 'bom.bin')) });
      expect(binary).toMatchObject(ok({ content: '', binary: true, totalSize: 1027 }));
      const text = await runtime.fs.readText({ path: runtimeRoot(path.join(root, 'bom.txt')) });
      expect(text).toMatchObject(ok({ content: '\ufefftext\n', truncated: false }));
    } finally {
      await runtime.dispose();
    }
  });

  it('reads only the returned prefix of a large text file and hashes nothing', async () => {
    const root = await makeRoot();
    await writeFile(path.join(root, 'large.txt'), 'line\n'.repeat(1_000_000));
    await writeFile(path.join(root, 'small.txt'), 'one\ntwo\n');
    const runtime = new FilesRuntime({ watcher: noopWatcher(), idleTtlMs: 0 });

    try {
      const large = await runtime.fs.readText({
        path: runtimeRoot(path.join(root, 'large.txt')),
        options: { maxBytes: 1024 },
      });
      expect(large.success).toBe(true);
      if (!large.success) throw large.error;
      expect(large.data.content).toBe('line\n'.repeat(205).slice(0, 1024));
      expect(large.data.truncated).toBe(true);
      expect(large.data.totalSize).toBe(5_000_000);
      // No ETag: the 5 MB file was not read to the end to hash it.
      expect(large.data.etag).toBeUndefined();
      expect(large.data.binary).toBeUndefined();

      const small = await runtime.fs.readText({ path: runtimeRoot(path.join(root, 'small.txt')) });
      expect(small).toEqual(
        ok({
          content: 'one\ntwo\n',
          truncated: false,
          totalSize: 8,
          etag: expect.stringMatching(/^sha256:/u),
        })
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('gives a truncated read no ETag; contentEtag supplies the one a write accepts', async () => {
    const root = await makeRoot();
    const file = path.join(root, 'large.txt');
    await writeFile(file, 'line\n'.repeat(100_000));
    const key = { path: runtimeRoot(file) };
    const runtime = new FilesRuntime({ watcher: noopWatcher(), idleTtlMs: 0 });

    try {
      for (const maxBytes of [1024, 0]) {
        const read = await runtime.fs.readText({ ...key, options: { maxBytes } });
        expect(read).toMatchObject(ok({ truncated: true, totalSize: 500_000 }));
        if (!read.success) throw read.error;
        expect(read.data.etag).toBeUndefined();
      }

      // Unchanged since the version was taken: the conditional write succeeds.
      const version = await runtime.fs.contentEtag(key);
      if (!version.success) throw version.error;
      expect(version.data).toEqual({
        etag: expect.stringMatching(/^sha256:/u),
        totalSize: 500_000,
      });
      await expect(
        runtime.fs.writeFile({
          ...key,
          content: 'replaced\n',
          precondition: { kind: 'etag', etag: version.data.etag },
        })
      ).resolves.toEqual(ok(undefined));

      // Changed on disk after the version was taken (same size): the write is refused.
      const stale = await runtime.fs.contentEtag(key);
      if (!stale.success) throw stale.error;
      await writeFile(file, 'REPLACED\n');
      await expect(
        runtime.fs.writeFile({
          ...key,
          content: 'lost update\n',
          precondition: { kind: 'etag', etag: stale.data.etag },
        })
      ).resolves.toMatchObject({ success: false, error: { type: 'etag-mismatch' } });
      await expect(readFile(file, 'utf8')).resolves.toBe('REPLACED\n');
    } finally {
      await runtime.dispose();
    }
  });

  it('serializes conditional writes against the same ETag', async () => {
    const root = await makeRoot();
    await writeFile(path.join(root, 'file.txt'), 'before');
    const runtime = new FilesRuntime({ watcher: noopWatcher(), idleTtlMs: 0 });

    try {
      const read = await runtime.fs.readText({
        path: runtimeRoot(path.join(root, 'file.txt')),
      });
      expect(read.success).toBe(true);
      if (!read.success) throw read.error;
      const etag = read.data.etag;
      if (!etag) throw new Error('A whole-file read carries an ETag');

      const writes = await Promise.all([
        runtime.fs.writeFile({
          path: runtimeRoot(path.join(root, 'file.txt')),
          content: 'first',
          precondition: { kind: 'etag', etag },
        }),
        runtime.fs.writeFile({
          path: runtimeRoot(path.join(root, 'file.txt')),
          content: 'second',
          precondition: { kind: 'etag', etag },
        }),
      ]);

      expect(writes.filter((result) => result.success)).toHaveLength(1);
      expect(writes.filter((result) => !result.success)).toEqual([
        expect.objectContaining({ error: expect.objectContaining({ type: 'etag-mismatch' }) }),
      ]);
      await expect(readFile(path.join(root, 'file.txt'), 'utf8')).resolves.toMatch(
        /^(first|second)$/u
      );
    } finally {
      await runtime.dispose();
    }
  });
});

async function makeRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-file-system-')));
  roots.push(root);
  return root;
}

function noopWatcher(): IWatchService {
  return {
    watch: () => ({ ready: async () => ok(undefined), release: async () => {} }),
    dispose: async () => {},
  };
}
