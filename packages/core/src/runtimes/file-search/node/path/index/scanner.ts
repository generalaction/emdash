import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { throwIfAborted } from '@emdash/shared/scheduling';
import type { ExclusionMatcher } from '#primitives/exclusion-policy/api';
import {
  joinPortableRelativePath,
  portableRelativePathParts,
  type PortableRelativePath,
} from '#primitives/path/api';
import {
  containsNativePath,
  portableRelativePathFromNative,
  sameNativePath,
} from '../../native-paths';
import type { PathIndexEntry } from './path-index-store';

export type PathScanOptions = Readonly<{
  signal: AbortSignal;
  exclusions: ExclusionMatcher;
}>;

/**
 * Traversal port for full-root and subtree scans. A subtree scan yields `relativeRoot` first and
 * spells every path as the disk stores it, which is not always how the caller spelled it.
 */
export interface PathScanner {
  scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry>;
}

/** Filesystem scanner that never follows directory symlinks or leaves the canonical root. */
export class NodePathScanner implements PathScanner {
  async *scan(
    rootPath: string,
    relativeRoot: PortableRelativePath,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    throwIfAborted(options.signal, 'Path scan cancelled');
    if (relativeRoot === '') {
      yield* this.scanDirectoryChildren(rootPath, relativeRoot, rootPath, options, true);
      return;
    }

    const stored = await storedSpelling(rootPath, relativeRoot);
    if (stored === null) return;
    const absolutePath = path.join(rootPath, ...portableRelativePathParts(stored));
    yield* this.scanEntry(rootPath, stored, absolutePath, options);
  }

  private async *scanEntry(
    rootPath: string,
    relativePath: PortableRelativePath,
    absolutePath: string,
    options: PathScanOptions
  ): AsyncIterable<PathIndexEntry> {
    throwIfAborted(options.signal, 'Path scan cancelled');
    let metadata;
    try {
      metadata = await lstat(absolutePath);
    } catch (error) {
      if (isSkippableEntryError(error)) return;
      throw error;
    }

    if (metadata.isSymbolicLink()) {
      const kind = await classifySafeSymlink(rootPath, absolutePath);
      if (!kind || options.exclusions.excludes(relativePath)) return;
      yield { path: relativePath, kind };
      return;
    }

    if (metadata.isFile()) {
      if (!options.exclusions.excludes(relativePath)) {
        yield { path: relativePath, kind: 'file' };
      }
      return;
    }
    if (!metadata.isDirectory() || options.exclusions.excludes(relativePath)) return;

    yield { path: relativePath, kind: 'directory' };
    yield* this.scanDirectoryChildren(rootPath, relativePath, absolutePath, options, false);
  }

  private async *scanDirectoryChildren(
    rootPath: string,
    relativePath: PortableRelativePath,
    absolutePath: string,
    options: PathScanOptions,
    isRoot: boolean
  ): AsyncIterable<PathIndexEntry> {
    throwIfAborted(options.signal, 'Path scan cancelled');
    let canonicalDirectory: string;
    let entries;
    try {
      canonicalDirectory = await realpath(absolutePath);
      if (!sameNativePath(absolutePath, canonicalDirectory)) return;
      entries = await readdir(canonicalDirectory, { withFileTypes: true });
    } catch (error) {
      if (!isRoot && isSkippableEntryError(error)) return;
      throw error;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      throwIfAborted(options.signal, 'Path scan cancelled');
      const childPath = joinPortableRelativePath(relativePath, entry.name);
      if (!childPath.success) continue;
      yield* this.scanEntry(
        rootPath,
        childPath.data,
        path.join(canonicalDirectory, entry.name),
        options
      );
    }
  }
}

async function classifySafeSymlink(
  rootPath: string,
  absolutePath: string
): Promise<'file' | 'directory' | null> {
  try {
    const canonical = await realpath(absolutePath);
    if (!containsNativePath(rootPath, canonical)) return null;
    const metadata = await stat(absolutePath);
    if (metadata.isFile()) return 'file';
    if (metadata.isDirectory()) return 'directory';
    return null;
  } catch (error) {
    if (isSkippableEntryError(error)) return null;
    throw error;
  }
}

/**
 * How the disk spells `relativePath`. A host that ignores letter case finds an entry under
 * spellings it does not store, such as the old name of a folder renamed from `Foo` to `foo`.
 * Null when nothing is there or a symlink lies on the way to it.
 */
async function storedSpelling(
  rootPath: string,
  relativePath: PortableRelativePath
): Promise<PortableRelativePath | null> {
  if (await hasSymlinkAncestor(rootPath, relativePath)) return null;
  const requested = path.join(rootPath, ...portableRelativePathParts(relativePath));
  try {
    // realpath answers with stored names. It follows a symlink, so that name comes from a listing.
    const stored = (await lstat(requested)).isSymbolicLink()
      ? await storedSymlinkPath(requested)
      : await realpath(requested);
    return portableRelativePathFromNative(rootPath, stored) ?? relativePath;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    // Something is there but cannot be resolved; the scan decides whether to skip it.
    return relativePath;
  }
}

async function storedSymlinkPath(requested: string): Promise<string> {
  const directory = await realpath(path.dirname(requested));
  const name = path.basename(requested);
  const names = await readdir(directory);
  if (names.includes(name)) return path.join(directory, name);
  const respelled = names.filter((other) => other.toLowerCase() === name.toLowerCase());
  return path.join(directory, respelled.length === 1 ? respelled[0] : name);
}

async function hasSymlinkAncestor(
  rootPath: string,
  relativePath: PortableRelativePath
): Promise<boolean> {
  const parts = portableRelativePathParts(relativePath);
  let current = rootPath;
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if (isSkippableEntryError(error)) return true;
      throw error;
    }
  }
  return false;
}

function isSkippableEntryError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === 'ENOENT' ||
    code === 'ENOTDIR' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'ELOOP'
  );
}
