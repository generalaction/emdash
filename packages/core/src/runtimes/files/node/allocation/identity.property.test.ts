import { mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runtimeRoot } from '#runtimes/files/node/testing/paths';
import { resolveRootIdentity } from './identity';

// Property: a files-runtime root's identity is its canonical directory, exactly. For
// every pair of directory spellings drawn from {the same name, its NFD/NFC form, its
// case variant, a symlink to it, an unrelated name}, the two resolved rootIds are equal
// if and only if both spellings are the same directory (same device and inode), on case-
// and normalization-sensitive and -insensitive file systems alike. Where the host cannot
// create symlinks (Windows without developer mode), the symlink spelling is left out.
//
// Guards:
// - 5ecdd1c8f2 (#3547): roots were keyed by a case/NFC-folded path, so on Linux two
//   distinct directories differing only by normalization or case shared one root, and
//   reads/writes of one landed in the other.

let base: string;
let counter = 0;
let canSymlink = true;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'files-identity-prop-')));
  await mkdir(path.join(base, 'probe'));
  canSymlink = await symlink(path.join(base, 'probe'), path.join(base, 'probe-link')).then(
    () => true,
    () => false
  );
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

type Variant = 'same' | 'nfd' | 'nfc' | 'upper' | 'symlink' | 'other';

const nameArb = fc.constantFrom('café', 'résumé', 'Ångström', 'naïve', 'mañana', 'Straße');

function spell(name: string, variant: Variant): string {
  switch (variant) {
    case 'same':
      return name;
    case 'nfd':
      return name.normalize('NFD');
    case 'nfc':
      return name.normalize('NFC');
    case 'upper':
      return name.toUpperCase();
    case 'symlink':
      return `${name}-link`;
    case 'other':
      return `${name}-other`;
  }
}

async function materialize(dir: string, name: string, variant: Variant): Promise<string> {
  const target = path.join(dir, spell(name, variant));
  if (variant === 'symlink') {
    // The same spelling twice in one case: the link is already there.
    await symlink(path.join(dir, name), target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  } else {
    await mkdir(target, { recursive: true });
  }
  return target;
}

describe('resolveRootIdentity (property)', () => {
  it('rootIds are equal exactly when the directories are the same', async () => {
    const variant = fc.constantFrom<Variant>(
      'same',
      'nfd',
      'nfc',
      'upper',
      ...(canSymlink ? (['symlink'] as const) : []),
      'other'
    );
    await fc.assert(
      fc.asyncProperty(nameArb, variant, variant, async (name, left, right) => {
        const dir = path.join(base, String((counter += 1)));
        await mkdir(path.join(dir, name), { recursive: true });
        const a = await materialize(dir, name, left);
        const b = await materialize(dir, name, right);
        const [idA, idB] = await Promise.all([
          resolveRootIdentity(runtimeRoot(a)),
          resolveRootIdentity(runtimeRoot(b)),
        ]);
        if (!idA.success || !idB.success) throw new Error('resolve failed');
        const [statA, statB] = await Promise.all([
          stat(a, { bigint: true }),
          stat(b, { bigint: true }),
        ]);
        const sameDirectory = statA.dev === statB.dev && statA.ino === statB.ino;
        expect(idA.data.rootId === idB.data.rootId).toBe(sameDirectory);
      })
    );
  });
});
