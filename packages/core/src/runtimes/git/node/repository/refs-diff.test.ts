import { describe, expect, it } from 'vitest';
import {
  gitRefsStateSchema,
  localBranchRefSchema,
  remoteBranchRefSchema,
  tagRefSchema,
  type GitBranch,
  type GitRefsState,
  type GitRemote,
  type GitRemoteHead,
  type GitTag,
} from '#runtimes/git/api';
import { computeBoundedRefsPatches, MAX_REFS_DIFF_PATCHES, type RefsPatch } from './refs-diff';

const ORIGIN: GitRemote = { name: 'origin', url: 'file:///remote.git' };

function oid(ch: string): string {
  return ch.repeat(40);
}

function localBranch(
  name: string,
  hex = 'a',
  extra: { remote?: GitRemote; divergence?: { ahead: number; behind: number } } = {}
): GitBranch {
  return {
    type: 'local',
    ref: localBranchRefSchema.parse(`refs/heads/${name}`),
    oid: oid(hex),
    ...(extra.remote ? { remote: extra.remote } : {}),
    ...(extra.divergence ? { divergence: extra.divergence } : {}),
  };
}

function remoteBranch(name: string, hex = 'a', remote: GitRemote = ORIGIN): GitBranch {
  return {
    type: 'remote',
    ref: remoteBranchRefSchema.parse(`refs/remotes/${remote.name}/${name}`),
    remote,
    oid: oid(hex),
  };
}

function tag(name: string, hex = 'a', message?: string): GitTag {
  return {
    ref: tagRefSchema.parse(`refs/tags/${name}`),
    oid: oid(hex),
    ...(message !== undefined ? { message } : {}),
  };
}

function remoteHead(remote: string, branch: string): GitRemoteHead {
  return {
    remote,
    ref: remoteBranchRefSchema.parse(`refs/remotes/${remote}/${branch}`),
  };
}

function refs(partial: Partial<GitRefsState> = {}): GitRefsState {
  return {
    branches: partial.branches ?? [],
    tags: partial.tags ?? [],
    remoteHeads: partial.remoteHeads ?? [],
  };
}

function applyRefsPatches(base: GitRefsState, patches: readonly RefsPatch[]): GitRefsState {
  const next: GitRefsState = {
    branches: [...base.branches],
    tags: [...base.tags],
    remoteHeads: [...base.remoteHeads],
  };
  for (const patch of patches) {
    const [field, index] = patch.path;
    const list = next[field] as unknown[];
    if (patch.op === 'remove') list.splice(index, 1);
    else if (patch.op === 'add') list.splice(index, 0, patch.value);
    else list[index] = patch.value;
  }
  return next;
}

describe('computeBoundedRefsPatches', () => {
  it('returns an empty patch list for identical and structurally equal sorted states', () => {
    const base = refs({
      branches: [
        localBranch('main', 'a', { remote: ORIGIN, divergence: { ahead: 1, behind: 0 } }),
        remoteBranch('main', 'a', ORIGIN),
      ],
      tags: [tag('v1.0', 'a', 'release')],
      remoteHeads: [remoteHead('origin', 'main')],
    });
    const freshRemote: GitRemote = { ...ORIGIN };
    const clone = refs({
      branches: [
        localBranch('main', 'a', { remote: freshRemote, divergence: { ahead: 1, behind: 0 } }),
        remoteBranch('main', 'a', freshRemote),
      ],
      tags: [tag('v1.0', 'a', 'release')],
      remoteHeads: [remoteHead('origin', 'main')],
    });

    expect(computeBoundedRefsPatches(base, base)).toEqual([]);
    expect(computeBoundedRefsPatches(base, clone)).toEqual([]);
  });

  it('handles entry from empty and exit to empty', () => {
    const empty = refs();
    const populated = refs({
      branches: [localBranch('main'), remoteBranch('main')],
      tags: [tag('v1')],
      remoteHeads: [remoteHead('origin', 'main')],
    });

    const enter = computeBoundedRefsPatches(empty, populated);
    expect(enter).not.toBeNull();
    expect(applyRefsPatches(empty, enter!)).toEqual(populated);

    const exit = computeBoundedRefsPatches(populated, empty);
    expect(exit).not.toBeNull();
    expect(exit?.every((patch) => patch.op === 'remove' && !('value' in patch))).toBe(true);
    expect(applyRefsPatches(populated, exit!)).toEqual(empty);
  });

  it('computes bounded row patches for first/middle/last adds, deletes, and sparse edits across all lists', () => {
    const prev = refs({
      branches: [
        localBranch('alpha', 'a'),
        localBranch('main', 'a', { remote: ORIGIN }),
        remoteBranch('b-mid', 'a'),
        remoteBranch('main', 'a'),
        remoteBranch('y-tail', 'a'),
      ],
      tags: [tag('v1', 'a'), tag('v2', 'a', 'old')],
      remoteHeads: [remoteHead('foo-bar', 'main'), remoteHead('foo', 'main')],
    });
    const next = refs({
      branches: [
        localBranch('0-first', 'c'),
        localBranch('main', 'a', { remote: ORIGIN, divergence: { ahead: 0, behind: 1 } }),
        remoteBranch('main', 'b'),
        remoteBranch('y-tail', 'a'),
        remoteBranch('z-last', 'd'),
      ],
      tags: [tag('v2', 'a', 'updated'), tag('v3', 'e')],
      remoteHeads: [remoteHead('foo-bar', 'main'), remoteHead('foo', 'develop')],
    });

    const patches = computeBoundedRefsPatches(prev, next);
    expect(patches).not.toBeNull();
    expect(patches).toEqual([
      { op: 'add', path: ['branches', 0], value: next.branches[0] },
      { op: 'remove', path: ['branches', 1] },
      { op: 'replace', path: ['branches', 1], value: next.branches[1] },
      { op: 'remove', path: ['branches', 2] },
      { op: 'replace', path: ['branches', 2], value: next.branches[2] },
      { op: 'add', path: ['branches', 4], value: next.branches[4] },
      { op: 'remove', path: ['tags', 0] },
      { op: 'replace', path: ['tags', 0], value: next.tags[0] },
      { op: 'add', path: ['tags', 1], value: next.tags[1] },
      { op: 'replace', path: ['remoteHeads', 1], value: next.remoteHeads[1] },
    ]);
    expect(gitRefsStateSchema.parse(applyRefsPatches(prev, patches!))).toEqual(next);
  });

  it('tracks optional fields, remote url changes, and non-ASCII names accurately', () => {
    const oldRemote: GitRemote = { name: 'origin', url: 'https://old.example/repo.git' };
    const newRemote: GitRemote = { name: 'origin', url: 'https://new.example/repo.git' };
    const prev = refs({
      branches: [
        localBranch('café', 'a', { remote: oldRemote, divergence: { ahead: 2, behind: 0 } }),
        localBranch('中文', 'a'),
        remoteBranch('café', 'a', oldRemote),
        remoteBranch('🌿-leaf', 'a', oldRemote),
      ],
      tags: [tag('v1-café', 'a', 'note')],
    });
    const next = refs({
      branches: [
        localBranch('café', 'a', { remote: newRemote }),
        localBranch('中文', 'a', { remote: newRemote }),
        remoteBranch('café', 'a', newRemote),
        remoteBranch('🌿-leaf', 'a', newRemote),
      ],
      tags: [tag('v1-café', 'a')],
    });

    const patches = computeBoundedRefsPatches(prev, next);
    expect(patches).not.toBeNull();
    expect(patches).toHaveLength(5);
    expect(applyRefsPatches(prev, patches!)).toEqual(next);
  });

  it('enforces the exact 64-edit cap across branches, tags, and remoteHeads', () => {
    const prevBranches = Array.from({ length: 70 }, (_, idx) =>
      remoteBranch(`b-${String(idx).padStart(3, '0')}`, 'a')
    );
    const makeNext = (branchEdits: number, tagEdits: number, headEdits: number) =>
      refs({
        branches: prevBranches.map((branch, idx) =>
          idx < branchEdits ? remoteBranch(`b-${String(idx).padStart(3, '0')}`, 'b') : branch
        ),
        tags: Array.from({ length: tagEdits }, (_, idx) =>
          tag(`t-${String(idx).padStart(2, '0')}`, 'c')
        ),
        remoteHeads: Array.from({ length: headEdits }, (_, idx) =>
          remoteHead(`r-${String(idx).padStart(2, '0')}`, 'main')
        ),
      });
    const prev = refs({ branches: prevBranches });

    const atCap = computeBoundedRefsPatches(prev, makeNext(60, 3, 1));
    expect(atCap).toHaveLength(MAX_REFS_DIFF_PATCHES);
    expect(applyRefsPatches(prev, atCap!)).toEqual(makeNext(60, 3, 1));

    expect(computeBoundedRefsPatches(prev, makeNext(60, 4, 1))).toBeNull();
    expect(computeBoundedRefsPatches(prev, makeNext(65, 0, 0))).toBeNull();
    expect(computeBoundedRefsPatches(prev, makeNext(0, 0, 0), -1)).toBeNull();
  });

  it('returns null on unordered, custom-sorted, or duplicate-key inputs', () => {
    const sorted = refs({ branches: [localBranch('alpha'), localBranch('zeta')] });
    const reversed = refs({ branches: [localBranch('zeta'), localBranch('alpha')] });
    const duplicate = refs({ branches: [localBranch('alpha', 'a'), localBranch('alpha', 'b')] });
    const dupHead = refs({
      remoteHeads: [remoteHead('origin', 'main'), remoteHead('origin', 'dev')],
    });

    expect(computeBoundedRefsPatches(reversed, structuredClone(reversed))).toBeNull();
    expect(computeBoundedRefsPatches(sorted, reversed)).toBeNull();
    expect(computeBoundedRefsPatches(sorted, duplicate)).toBeNull();
    expect(computeBoundedRefsPatches(refs(), dupHead)).toBeNull();
  });
});
