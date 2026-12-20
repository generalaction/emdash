import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolvePreservedEntries } from './preserve-patterns';

describe('resolvePreservedEntries', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-preserve-')));
    await fs.mkdir(path.join(root, 'dist'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist', 'out.js'), 'built\n');
    await fs.mkdir(path.join(root, 'dist-old'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist-old', 'out.js'), 'old\n');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reduces nested matches to their parent even when a sibling sorts between them', async () => {
    // Sorted matches are dist, dist-old, dist/out.js: the sibling dist-old
    // sorts between the parent and its nested match ('-' < '/').
    const { entries } = await resolvePreservedEntries(root, ['dist', 'dist-*', 'dist/out.js']);
    expect(entries).toEqual(['dist', 'dist-old']);
  });
});
