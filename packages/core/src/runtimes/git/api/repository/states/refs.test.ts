import { describe, expect, it } from 'vitest';
import { gitBranchSchema, gitRefsStateSchema } from './refs';

const origin = { name: 'origin', url: 'https://example.com/owner/repository.git' };
const oidA = 'a'.repeat(40);
const oidB = 'b'.repeat(40);

describe('gitBranchSchema', () => {
  it('accepts valid local and remote branches with optional fields', () => {
    const localMinimal = { type: 'local' as const, ref: 'refs/heads/main', oid: oidA };
    const localFull = {
      type: 'local' as const,
      ref: 'refs/heads/feature/topic',
      remote: origin,
      oid: oidA,
      divergence: { ahead: 2, behind: 1 },
    };
    const remote = {
      type: 'remote' as const,
      ref: 'refs/remotes/origin/main',
      remote: origin,
      oid: oidB,
    };

    expect(gitBranchSchema.parse(localMinimal)).toEqual(localMinimal);
    expect(gitBranchSchema.parse(localFull)).toEqual(localFull);
    expect(gitBranchSchema.parse(remote)).toEqual(remote);
  });

  it('strips unknown keys on valid local and remote branches', () => {
    const parsedLocal = gitBranchSchema.parse({
      type: 'local',
      ref: 'refs/heads/main',
      oid: oidA,
      remote: { ...origin, extraRemote: true },
      divergence: { ahead: 0, behind: 0, extraDiv: 1 },
      extra: 'ignored',
    });
    expect(parsedLocal).toEqual({
      type: 'local',
      ref: 'refs/heads/main',
      oid: oidA,
      remote: origin,
      divergence: { ahead: 0, behind: 0 },
    });

    const parsedRemote = gitBranchSchema.parse({
      type: 'remote',
      ref: 'refs/remotes/origin/main',
      remote: { ...origin, extraRemote: true },
      oid: oidB,
      divergence: { ahead: 1, behind: 0 },
      extra: 'ignored',
    });
    expect(parsedRemote).toEqual({
      type: 'remote',
      ref: 'refs/remotes/origin/main',
      remote: origin,
      oid: oidB,
    });
  });

  it.each([
    ['null', null],
    ['primitive', 'refs/heads/main'],
    ['missing discriminator', { ref: 'refs/heads/main', oid: oidA }],
    ['unknown discriminator', { type: 'tag', ref: 'refs/heads/main', oid: oidA }],
    ['non-string discriminator', { type: 1, ref: 'refs/heads/main', oid: oidA }],
    ['local with remote ref', { type: 'local', ref: 'refs/remotes/origin/main', oid: oidA }],
    ['local with bare ref', { type: 'local', ref: 'main', oid: oidA }],
    ['local with empty prefix', { type: 'local', ref: 'refs/heads/', oid: oidA }],
    ['local missing oid', { type: 'local', ref: 'refs/heads/main' }],
    [
      'local non-int divergence',
      { type: 'local', ref: 'refs/heads/main', oid: oidA, divergence: { ahead: 1.5, behind: 0 } },
    ],
    [
      'remote with local ref',
      { type: 'remote', ref: 'refs/heads/main', remote: origin, oid: oidB },
    ],
    ['remote missing remote', { type: 'remote', ref: 'refs/remotes/origin/main', oid: oidB }],
    ['remote empty prefix', { type: 'remote', ref: 'refs/remotes/', remote: origin, oid: oidB }],
    ['remote missing oid', { type: 'remote', ref: 'refs/remotes/origin/main', remote: origin }],
  ])('rejects %s', (_label, input) => {
    expect(gitBranchSchema.safeParse(input).success).toBe(false);
  });
});

describe('gitRefsStateSchema', () => {
  it('validates branches, tags, and remoteHeads together', () => {
    const state = {
      branches: [
        { type: 'local' as const, ref: 'refs/heads/main', oid: oidA },
        { type: 'remote' as const, ref: 'refs/remotes/origin/main', remote: origin, oid: oidB },
      ],
      tags: [
        { ref: 'refs/tags/v1.0.0', oid: oidA },
        { ref: 'refs/tags/v1.0.1', oid: oidB, message: 'annotated' },
      ],
      remoteHeads: [{ remote: 'origin', ref: 'refs/remotes/origin/main' }],
    };

    expect(gitRefsStateSchema.parse({ ...state, unknownRoot: true })).toEqual(state);
    expect(
      gitRefsStateSchema.safeParse({ ...state, tags: [{ ref: 'refs/heads/main', oid: oidA }] })
        .success
    ).toBe(false);
    expect(
      gitRefsStateSchema.safeParse({
        ...state,
        remoteHeads: [{ remote: 'origin', ref: 'refs/heads/main' }],
      }).success
    ).toBe(false);
  });
});
