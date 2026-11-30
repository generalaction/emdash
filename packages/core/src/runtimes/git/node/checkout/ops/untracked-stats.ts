import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { PortableRelativePath } from '#primitives/path/api';
import type { UntrackedFileStats } from '#runtimes/git/api';

/** Bytes sniffed for a NUL to classify a file as binary, as git does. */
export const UNTRACKED_BINARY_SNIFF_BYTES = 8 * 1024;
/** Text files larger than this get no line count; they are never read past the sniff. */
export const UNTRACKED_LINE_COUNT_MAX_BYTES = 256 * 1024;
/** Bytes one stats pass may read for files missing from the cache. */
export const UNTRACKED_STATS_PASS_BUDGET_BYTES = 32 * 1024 * 1024;
const CONCURRENCY = 8;
// Windows has neither flag; symlinks and special files are rejected by `lstat` before any open.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const NOT_COUNTED: UntrackedFileStats = { lines: null, binary: false };

type FileVersion = { size: number; mtimeMs: number; ctimeMs: number; ino: number };
type CacheEntry = FileVersion & { stats: UntrackedFileStats };

export type UntrackedStatsOptions = {
  passBudgetBytes?: number;
  /** Test seams: every file opened, and every byte range read from disk. */
  onOpen?: (filePath: PortableRelativePath) => void;
  onRead?: (filePath: PortableRelativePath, bytes: number) => void;
};

/**
 * Line counts and binary flags for a checkout's untracked files, computed from `lstat` and
 * at most the first {@link UNTRACKED_LINE_COUNT_MAX_BYTES} of a text file.
 *
 * Only regular files are ever opened: symlinks (on every platform), FIFOs, sockets and
 * devices are decided from `lstat` alone, and a file whose parent directory resolves
 * outside the checkout is not read. A binary file costs one
 * {@link UNTRACKED_BINARY_SNIFF_BYTES} sniff whatever its size. Results are cached by
 * (size, mtime, ctime, inode): a cache hit opens nothing.
 *
 * Lines are counted as `git diff --numstat` counts additions for a new file: one per
 * newline, plus one for a final line without a newline. Binary files, files over the
 * limit, and anything that is not a regular file get `lines: null`.
 */
export class UntrackedStatsCache {
  private readonly cache = new Map<PortableRelativePath, CacheEntry>();

  constructor(private readonly options: UntrackedStatsOptions = {}) {}

  /** Cached entries (tests). */
  get size(): number {
    return this.cache.size;
  }

  async compute(
    checkoutRoot: string,
    paths: readonly PortableRelativePath[]
  ): Promise<Map<PortableRelativePath, UntrackedFileStats>> {
    const result = new Map<PortableRelativePath, UntrackedFileStats>();
    const realRoot = await realpath(checkoutRoot).catch(() => null);
    let budget = this.options.passBudgetBytes ?? UNTRACKED_STATS_PASS_BUDGET_BYTES;
    const reserve = (bytes: number): boolean => {
      if (bytes > budget) return false;
      budget -= bytes;
      return true;
    };
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < paths.length) {
        const relative = paths[next++]!;
        const stats = await this.statsFor(checkoutRoot, realRoot, relative, reserve);
        if (stats) result.set(relative, stats);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, paths.length) }, worker));

    const current = new Set(paths);
    for (const key of this.cache.keys()) if (!current.has(key)) this.cache.delete(key);
    return result;
  }

  /** Returns undefined when the file has no stats this pass (budget, or changed under us). */
  private async statsFor(
    checkoutRoot: string,
    realRoot: string | null,
    relative: PortableRelativePath,
    reserve: (bytes: number) => boolean
  ): Promise<UntrackedFileStats | undefined> {
    const filePath = path.join(checkoutRoot, relative);
    let info: Stats;
    try {
      info = await lstat(filePath);
    } catch {
      this.cache.delete(relative);
      return NOT_COUNTED;
    }
    if (!info.isFile()) {
      this.cache.delete(relative);
      return NOT_COUNTED;
    }
    const hit = this.cache.get(relative);
    if (hit && sameVersion(hit, info)) return hit.stats;
    if (!realRoot || !(await insideRoot(realRoot, path.dirname(filePath)))) {
      this.cache.delete(relative);
      return NOT_COUNTED;
    }

    const sniffLength = Math.min(info.size, UNTRACKED_BINARY_SNIFF_BYTES);
    if (!reserve(sniffLength)) return undefined;
    let handle: FileHandle;
    try {
      handle = await open(filePath, OPEN_FLAGS);
    } catch {
      return NOT_COUNTED;
    }
    this.options.onOpen?.(relative);
    try {
      const opened = await handle.stat();
      // Replaced between lstat and open: decide on a later pass.
      if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) return undefined;

      const sniff = await this.readRange(handle, relative, 0, sniffLength);
      let stats: UntrackedFileStats;
      if (sniff.includes(0)) {
        stats = { lines: null, binary: true };
      } else if (info.size > UNTRACKED_LINE_COUNT_MAX_BYTES) {
        stats = NOT_COUNTED;
      } else {
        if (!reserve(info.size - sniffLength)) return undefined;
        const rest = await this.readRange(handle, relative, sniffLength, info.size - sniffLength);
        const last = (rest.length > 0 ? rest : sniff).at(-1);
        const unterminated = last !== undefined && last !== 10 ? 1 : 0;
        stats = { lines: countLines(sniff) + countLines(rest) + unterminated, binary: false };
      }
      // A read torn by a concurrent write is neither returned nor cached.
      const after = await handle.stat();
      if (!sameVersion(versionOf(info), after)) return undefined;
      this.cache.set(relative, { ...versionOf(info), stats });
      return stats;
    } catch {
      return NOT_COUNTED;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  private async readRange(
    handle: FileHandle,
    relative: PortableRelativePath,
    position: number,
    length: number
  ): Promise<Buffer> {
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (length > 0) this.options.onRead?.(relative, filled);
    return buffer.subarray(0, filled);
  }
}

function versionOf(info: Stats): FileVersion {
  return { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino };
}

function sameVersion(a: FileVersion, b: FileVersion): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
}

async function insideRoot(realRoot: string, directory: string): Promise<boolean> {
  try {
    const relative = path.relative(realRoot, await realpath(directory));
    const escapes = relative === '..' || relative.startsWith(`..${path.sep}`);
    return !escapes && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

/** Newline count; the caller adds one for a final line without a newline. */
function countLines(content: Uint8Array): number {
  let lines = 0;
  for (const byte of content) if (byte === 10) lines += 1;
  return lines;
}
