import { execFile } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PortableRelativePath } from '#primitives/path/api';
import {
  UNTRACKED_BINARY_SNIFF_BYTES,
  UNTRACKED_LINE_COUNT_MAX_BYTES,
  UntrackedStatsCache,
} from './untracked-stats';

const p = (value: string) => value as PortableRelativePath;
const KiB = 1024;
const SNIFF = UNTRACKED_BINARY_SNIFF_BYTES;

describe('UntrackedStatsCache', () => {
  let root: string;
  let outside: string;
  let reads: Map<string, number>;
  let opens: string[];
  let cache: UntrackedStatsCache;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'emdash-untracked-stats-'));
    outside = await mkdtemp(path.join(tmpdir(), 'emdash-untracked-outside-'));
    reads = new Map();
    opens = [];
    cache = new UntrackedStatsCache({
      onOpen: (file) => opens.push(file),
      onRead: (file, bytes) => reads.set(file, (reads.get(file) ?? 0) + bytes),
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('counts lines of small text files the way numstat does', async () => {
    await writeFile(path.join(root, 'a.md'), 'one\ntwo\nthree\n');
    await writeFile(path.join(root, 'b.md'), 'one\ntwo');
    await writeFile(path.join(root, 'empty.md'), '');

    const stats = await cache.compute(root, [p('a.md'), p('b.md'), p('empty.md')]);

    expect(stats.get(p('a.md'))).toEqual({ lines: 3, binary: false });
    expect(stats.get(p('b.md'))).toEqual({ lines: 2, binary: false });
    expect(stats.get(p('empty.md'))).toEqual({ lines: 0, binary: false });
  });

  it('reads a text file between the sniff and the limit in full, once', async () => {
    const text = 'x'.repeat(99) + '\n';
    await writeFile(path.join(root, 'mid.txt'), text.repeat(1000)); // 100,000 bytes
    await writeFile(path.join(root, 'odd.txt'), text.repeat(100) + 'tail'); // no final newline

    const stats = await cache.compute(root, [p('mid.txt'), p('odd.txt')]);

    expect(stats.get(p('mid.txt'))).toEqual({ lines: 1000, binary: false });
    expect(stats.get(p('odd.txt'))).toEqual({ lines: 101, binary: false });
    expect(reads.get('mid.txt')).toBe(100_000);
  });

  it('gives large text files no count and reads only the sniff', async () => {
    const line = 'x'.repeat(99) + '\n';
    await writeFile(path.join(root, 'large.txt'), line.repeat(UNTRACKED_LINE_COUNT_MAX_BYTES / 50));

    const stats = await cache.compute(root, [p('large.txt')]);

    expect(stats.get(p('large.txt'))).toEqual({ lines: null, binary: false });
    expect(reads.get('large.txt')).toBe(SNIFF);
  });

  it('costs one sniff for a binary file of any size, including under the limit', async () => {
    const sizes = {
      'tiny.bin': 100,
      'nine.bin': 9 * KiB,
      'mid.bin': 100 * KiB,
      'max.bin': 256 * KiB,
    };
    for (const [name, size] of Object.entries(sizes)) {
      const bytes = Buffer.alloc(size, 0x41);
      bytes[0] = 0;
      await writeFile(path.join(root, name), bytes);
    }
    const big = Buffer.alloc(2 * 1024 * KiB, 7);
    big[10] = 0;
    await writeFile(path.join(root, 'big.bin'), big);
    await writeFile(path.join(root, 'sparse.bin'), '');
    await truncate(path.join(root, 'sparse.bin'), 100 * 1024 * KiB);
    const names = [...Object.keys(sizes), 'big.bin', 'sparse.bin'];

    const stats = await cache.compute(root, names.map(p));

    for (const name of names) {
      expect(stats.get(p(name))).toEqual({ lines: null, binary: true });
      expect(reads.get(name)).toBe(name === 'tiny.bin' ? 100 : SNIFF);
    }
  });

  it('opens nothing on a cache hit, and rereads a file after it changes', async () => {
    const file = path.join(root, 'a.md');
    await writeFile(file, 'one\n');
    await cache.compute(root, [p('a.md')]);
    reads.clear();
    opens.length = 0;

    await cache.compute(root, [p('a.md')]);
    expect(opens).toEqual([]);
    expect(reads.size).toBe(0);

    await writeFile(file, 'one\ntwo\n');
    await utimes(file, new Date(), new Date(Date.now() + 5_000));
    const stats = await cache.compute(root, [p('a.md')]);
    expect(stats.get(p('a.md'))).toEqual({ lines: 2, binary: false });
    expect(reads.get('a.md')).toBe(8);
  });

  it('keys the cache on ctime: a same-size rewrite with the old mtime is read again', async () => {
    const file = path.join(root, 'a.md');
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
    await writeFile(file, 'aaaa\n');
    await utimes(file, pinned, pinned);
    const original = await lstat(file);
    await cache.compute(root, [p('a.md')]);

    await writeFile(file, 'b\nb\nb');
    await utimes(file, pinned, pinned);
    // ctime only moves forward; touch it until it differs from the cached one.
    while ((await lstat(file)).ctimeMs === original.ctimeMs) await chmod(file, 0o644);
    const rewritten = await lstat(file);
    expect([rewritten.size, rewritten.mtimeMs, rewritten.ino]).toEqual([
      original.size,
      original.mtimeMs,
      original.ino,
    ]);

    const stats = await cache.compute(root, [p('a.md')]);
    expect(stats.get(p('a.md'))).toEqual({ lines: 3, binary: false });
  });

  it('never opens a symlink, a FIFO, or a file whose parent leaves the worktree', async () => {
    await writeFile(path.join(outside, 'secret.txt'), 'secret\n');
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.md'));
    await symlink(outside, path.join(root, 'escape'));
    await promisify(execFile)('mkfifo', [path.join(root, 'pipe')]);
    await mkdir(path.join(root, 'dir'));

    const stats = await cache.compute(root, [
      p('link.md'),
      p('escape/secret.txt'),
      p('pipe'),
      p('dir'),
      p('missing.md'),
    ]);

    for (const name of ['link.md', 'escape/secret.txt', 'pipe', 'dir', 'missing.md']) {
      expect(stats.get(p(name))).toEqual({ lines: null, binary: false });
    }
    expect(opens).toEqual([]);
    expect(reads.size).toBe(0);
  });

  it('evicts an entry when the path stops being a regular file', async () => {
    const file = path.join(root, 'a.md');
    await writeFile(file, 'one\n');
    await cache.compute(root, [p('a.md')]);
    expect(cache.size).toBe(1);

    await unlink(file);
    await symlink(path.join(outside, 'nowhere'), file, 'junction');
    const stats = await cache.compute(root, [p('a.md')]);

    expect(stats.get(p('a.md'))).toEqual({ lines: null, binary: false });
    expect(cache.size).toBe(0);
  });

  it('stops reading at the pass budget and fills the rest in on a later pass', async () => {
    const budgeted = new UntrackedStatsCache({ passBudgetBytes: 10 });
    // Either file fits the budget alone; both together do not.
    await writeFile(path.join(root, 'a.md'), 'aaaaaa\n');
    await writeFile(path.join(root, 'b.md'), 'bbbbbb\n');

    const first = await budgeted.compute(root, [p('a.md'), p('b.md')]);
    expect(first.size).toBe(1);

    const second = await budgeted.compute(root, [p('a.md'), p('b.md')]);
    expect(second.get(p('a.md'))).toEqual({ lines: 1, binary: false });
    expect(second.get(p('b.md'))).toEqual({ lines: 1, binary: false });
  });
});
