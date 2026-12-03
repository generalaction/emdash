import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runtimeRoot } from '#runtimes/files/node/testing/paths';
import { resolveRootIdentity } from './identity';

// Property: a files-runtime root's identity is its canonical directory, exactly. For
// every pair of directory spellings drawn from {the same name, its NFD/NFC form, its
// case variant, a symlink to it, an unrelated name}, the two resolved rootIds are equal
// if and only if the OS resolves both spellings to the same directory (realpath).
//
// Guards:
// - 5ecdd1c8f2 (#3547): roots were keyed by a case/NFC-folded path, so on Linux two
//   distinct directories differing only by normalization or case shared one root, and
//   reads/writes of one landed in the other.

const params = { seed: 0x3547, numRuns: Number(process.env.FC_NUM_RUNS ?? 100) };

let base: string;
let counter = 0;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'files-identity-prop-')));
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
    await symlink(path.join(dir, name), target).catch(() => undefined);
  } else {
    await mkdir(target, { recursive: true });
  }
  return target;
}

describe('resolveRootIdentity (property)', () => {
  it('rootIds are equal exactly when the directories are the same', async () => {
    const variant = fc.constantFrom<Variant>('same', 'nfd', 'nfc', 'upper', 'symlink', 'other');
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
        const sameDirectory = (await realpath(a)) === (await realpath(b));
        expect(idA.data.rootId === idB.data.rootId).toBe(sameDirectory);
      }),
      params
    );
  });
});
