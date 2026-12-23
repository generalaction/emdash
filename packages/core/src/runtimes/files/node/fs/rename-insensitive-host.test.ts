import type { StatOptions } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FilesRuntime } from '#runtimes/files/node/files-runtime';
import { runtimeRoot } from '#runtimes/files/node/testing/paths';

// Emulates a host whose filesystem compares names without case (APFS and NTFS by
// default): lstat finds an entry under any spelling of its name.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    lstat: vi.fn(async (input: string, options?: StatOptions) => {
      const folder = path.dirname(input);
      const name = path.basename(input).toLowerCase();
      const names = await actual.readdir(folder).catch(() => []);
      const stored = names.find((entry) => entry.toLowerCase() === name);
      return actual.lstat(stored === undefined ? input : path.join(folder, stored), options);
    }),
  };
});

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('rename on an insensitive host', () => {
  it('renames when only the letter case changes', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-files-rename-')));
    roots.push(root);
    await writeFile(path.join(root, 'Readme.md'), 'hello\n');
    await writeFile(path.join(root, 'notes.md'), 'notes\n');
    const runtime = new FilesRuntime({
      watcher: {
        watch: () => ({ ready: async () => ok(undefined), release: async () => {} }),
        dispose: async () => {},
      },
      idleTtlMs: 0,
    });

    try {
      await expect(
        runtime.fs.rename({
          from: runtimeRoot(path.join(root, 'Readme.md')),
          to: runtimeRoot(path.join(root, 'README.md')),
        })
      ).resolves.toEqual({ success: true, data: undefined });
      expect((await readdir(root)).sort()).toEqual(['README.md', 'notes.md']);

      // A different file that only matches by case is still not replaced.
      await expect(
        runtime.fs.rename({
          from: runtimeRoot(path.join(root, 'notes.md')),
          to: runtimeRoot(path.join(root, 'readme.md')),
        })
      ).resolves.toMatchObject({ success: false, error: { type: 'already-exists' } });
      await expect(readFile(path.join(root, 'README.md'), 'utf8')).resolves.toBe('hello\n');
    } finally {
      await runtime.dispose();
    }
  });
});
