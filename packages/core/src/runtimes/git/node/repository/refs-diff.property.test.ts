/**
 * Law: Whenever `computeBoundedRefsPatches(prev, next, maxPatches)` returns a patch array,
 * (1) its length is at most `maxPatches`,
 * (2) every patch targets only fixed list fields (`branches`, `tags`, `remoteHeads`) at numeric
 *     indices, with complete row values on `add`/`replace` and no `value` on `remove`,
 * (3) applying the patches sequentially to `prev` yields an exact deep-equal copy of `next` in the
 *     exact element order of `next`, and
 * (4) identical sorted inputs emit `[]`, while unordered or duplicate-key inputs return `null`.
 */
import { isDeepEqual } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  localBranchRefSchema,
  remoteBranchRefSchema,
  tagRefSchema,
  type GitBranch,
  type GitRefsState,
  type GitRemote,
  type GitRemoteHead,
  type GitTag,
} from '#runtimes/git/api';
import { computeBoundedRefsPatches, type RefsPatch } from './refs-diff';

const OID_CHARS = ['a', 'b', 'c', '1', '2'] as const;
const NAME_PARTS = [
  'alpha',
  'beta',
  'main',
  'release/v1',
  'feat-0',
  'feat/1',
  'café',
  '中文',
  '🌿',
  'zzz',
] as const;
const REMOTES = ['foo', 'foo-bar', 'origin', 'upstream'] as const;

const oidArb = fc.constantFrom(...OID_CHARS).map((ch) => ch.repeat(40));
const nameArb = fc
  .tuple(fc.constantFrom(...NAME_PARTS), fc.integer({ min: 0, max: 35 }))
  .map(([part, n]) => `${part}-${String(n).padStart(2, '0')}`);

const remoteArb: fc.Arbitrary<GitRemote> = fc.record({
  name: fc.constantFrom(...REMOTES),
  url: fc.constantFrom('file:///r1.git', 'file:///r2.git'),
});

const localBranchArb: fc.Arbitrary<GitBranch> = fc
  .record({
    name: nameArb,
    oid: oidArb,
    remote: fc.option(remoteArb, { nil: undefined }),
    divergence: fc.option(
      fc.record({ ahead: fc.integer({ min: 0, max: 5 }), behind: fc.integer({ min: 0, max: 5 }) }),
      { nil: undefined }
    ),
  })
  .map(({ name, oid, remote, divergence }) => ({
    type: 'local' as const,
    ref: localBranchRefSchema.parse(`refs/heads/${name}`),
    oid,
    ...(remote ? { remote } : {}),
    ...(divergence ? { divergence } : {}),
  }));

const remoteBranchArb: fc.Arbitrary<GitBranch> = fc
  .record({ name: nameArb, oid: oidArb, remote: remoteArb })
  .map(({ name, oid, remote }) => ({
    type: 'remote' as const,
    ref: remoteBranchRefSchema.parse(`refs/remotes/${remote.name}/${name}`),
    remote,
    oid,
  }));

const tagArb: fc.Arbitrary<GitTag> = fc
  .record({
    name: nameArb,
    oid: oidArb,
    message: fc.option(fc.constantFrom('release', 'café note', 'fix'), { nil: undefined }),
  })
  .map(({ name, oid, message }) => ({
    ref: tagRefSchema.parse(`refs/tags/${name}`),
    oid,
    ...(message !== undefined ? { message } : {}),
  }));

const remoteHeadArb: fc.Arbitrary<GitRemoteHead> = fc
  .record({
    remote: fc.constantFrom(...REMOTES),
    branch: fc.constantFrom('main', 'dev', 'release'),
  })
  .map(({ remote, branch }) => ({
    remote,
    ref: remoteBranchRefSchema.parse(`refs/remotes/${remote}/${branch}`),
  }));

function sortUnique<T>(items: T[], keyOf: (item: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) byKey.set(keyOf(item), item);
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}

const sortedRefsArb: fc.Arbitrary<GitRefsState> = fc
  .record({
    branches: fc.array(fc.oneof(localBranchArb, remoteBranchArb), { maxLength: 24 }),
    tags: fc.array(tagArb, { maxLength: 10 }),
    remoteHeads: fc.array(remoteHeadArb, { maxLength: 4 }),
  })
  .map(({ branches, tags, remoteHeads }) => ({
    branches: sortUnique(branches, (b) => b.ref),
    tags: sortUnique(tags, (t) => t.ref),
    remoteHeads: sortUnique(remoteHeads, (h) => `${h.remote}/`),
  }));

function applyRefsPatches(base: GitRefsState, patches: readonly RefsPatch[]): GitRefsState {
  const next: GitRefsState = {
    branches: [...base.branches],
    tags: [...base.tags],
    remoteHeads: [...base.remoteHeads],
  };
  for (const patch of patches) {
    const [field, index] = patch.path;
    const list = next[field] as unknown[];
    if (patch.op === 'remove') {
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(list.length);
      list.splice(index, 1);
    } else if (patch.op === 'add') {
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThanOrEqual(list.length);
      list.splice(index, 0, patch.value);
    } else {
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(list.length);
      list[index] = patch.value;
    }
  }
  return next;
}

describe('computeBoundedRefsPatches properties', () => {
  it('produces exact, order-preserving, bounded row patches for any sorted pair', () => {
    fc.assert(
      fc.property(
        sortedRefsArb,
        sortedRefsArb,
        fc.integer({ min: 0, max: 64 }),
        (prev, next, maxPatches) => {
          const patches = computeBoundedRefsPatches(prev, next, maxPatches);
          if (patches === null) {
            expect(isDeepEqual(prev, next)).toBe(false);
            return;
          }
          expect(patches.length).toBeLessThanOrEqual(maxPatches);
          for (const patch of patches) {
            expect(['branches', 'tags', 'remoteHeads']).toContain(patch.path[0]);
            expect(Number.isInteger(patch.path[1]) && patch.path[1] >= 0).toBe(true);
            if (patch.op === 'remove') expect('value' in patch).toBe(false);
          }
          expect(isDeepEqual(applyRefsPatches(prev, patches), next)).toBe(true);
          if (isDeepEqual(prev, next)) expect(patches).toHaveLength(0);
        }
      )
    );
  });

  it('always falls back to null when either branch list is unordered or has duplicate keys', () => {
    fc.assert(
      fc.property(
        sortedRefsArb.filter((state) => state.branches.length >= 2),
        fc.boolean(),
        (state, makeDuplicate) => {
          const corrupted: GitRefsState = {
            ...state,
            branches: makeDuplicate
              ? [state.branches[0]!, state.branches[0]!, ...state.branches.slice(1)]
              : [state.branches[1]!, state.branches[0]!, ...state.branches.slice(2)],
          };
          expect(computeBoundedRefsPatches(state, corrupted)).toBeNull();
          expect(computeBoundedRefsPatches(corrupted, state)).toBeNull();
        }
      )
    );
  });
});
