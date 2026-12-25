import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { parsePortableRelativePath, type PortableRelativePath } from '#primitives/path/api';

export function relativePath(input: string): PortableRelativePath {
  const parsed = parsePortableRelativePath(input, { unicodeNormalization: 'preserve' });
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
