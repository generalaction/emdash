import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtimeRoot } from '#runtimes/files/node/testing/paths';
import { resolveRootIdentity } from './identity';

// Emulates a host whose filesystem compares names insensitively to Unicode
// normalization and case (APFS/HFS+ by default, NTFS for case): realpath
// answers every spelling of a directory with the one name stored on disk.
const stored = new Map<string, string>();

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: vi.fn(async (input: string) => {
      return actual.realpath(stored.get(insensitive(input)) ?? input);
    }),
  };
});

function insensitive(value: string): string {
  return value.normalize('NFD').toLowerCase();
}

const cleanup: string[] = [];

afterEach(async () => {
  stored.clear();
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe.skipIf(process.platform === 'win32')('resolveRootIdentity on an insensitive host', () => {
  it('gives every spelling of one directory the root id of its stored name', async () => {
    const base = await fs.realpath(await mkdtemp(path.join(tmpdir(), 'emdash-files-rootid-')));
    cleanup.push(base);
    const onDisk = path.join(base, 'Cafe\u0301');
    await mkdir(onDisk);
    stored.set(insensitive(onDisk), onDisk);

    const spellings = ['Caf\u00e9', 'Cafe\u0301', 'caf\u00e9', 'CAFE\u0301'].map((name) =>
      path.join(base, name)
    );
    const ids = new Set<string>();
    for (const spelling of spellings) {
      for (const scope of ['recursive', 'children'] as const) {
        const resolved = await resolveRootIdentity(runtimeRoot(spelling), scope);
        if (!resolved.success) throw new Error(`Expected ${spelling} to resolve`);
        expect(resolved.data.rootPath).toBe(onDisk);
        ids.add(resolved.data.rootId);
      }
    }
    expect(ids.size).toBe(2);
  });
});
