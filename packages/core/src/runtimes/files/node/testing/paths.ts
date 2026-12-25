import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import {
  parseAbsolute,
  parsePortableRelativePath,
  type HostAbsolutePath,
  type PortableRelativePath,
} from '#primitives/path/api';

export function runtimeRoot(input: string): HostAbsolutePath {
  const parsed = parseAbsolute(input, {
    profile: {
      style: path.sep === '\\' ? 'win32' : 'posix',
      unicodeNormalization: 'preserve',
    },
  });
  if (!parsed.success) throw new Error(parsed.error.message);
  return parsed.data;
}

export function relativePath(input: string): PortableRelativePath {
  const parsed = parsePortableRelativePath(input, { unicodeNormalization: 'preserve' });
  if (!parsed.success) throw new Error(parsed.error.message);
  return parsed.data;
}

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

export async function makeRoot(prefix: string): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix))).then((root) => {
    roots.push(root);
    return root;
  });
}
