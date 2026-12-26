import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { parsePortableRelativePath, type PortableRelativePath } from '#primitives/path/api';

export function relativePath(input: string): PortableRelativePath {
  const parsed = parsePortableRelativePath(input);
  if (!parsed.success) throw new Error(parsed.error.message);
  return parsed.data;
}

export function createTempRoots(prefix: string): () => Promise<string> {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });
  return async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), prefix));
    roots.push(root);
    return realpath(root);
  };
}

/** Whether the temp directory finds a file under a spelling that differs only in letter case. */
export function tempDirectoryIgnoresLetterCase(): boolean {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'emdash-letter-case-'));
  try {
    writeFileSync(path.join(directory, 'Probe'), '');
    return existsSync(path.join(directory, 'probe'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
