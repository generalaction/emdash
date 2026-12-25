import type { GitBranchRef } from '@emdash/core/runtimes/git/api';
import { describe, expect, it } from 'vitest';
import { resolveInitialBaseBranch } from './base-branch';

const originRemote = { name: 'origin', url: 'git@github.com:owner/repo.git' };
const upstreamRemote = { name: 'upstream', url: 'git@github.com:upstream/repo.git' };

describe('resolveInitialBaseBranch', () => {
  it('uses the selected remote when multiple remotes share the default branch name', () => {
    const branches: GitBranchRef[] = [
      { type: 'remote', remote: originRemote, branch: 'main' },
      { type: 'remote', remote: upstreamRemote, branch: 'main' },
    ];
    const defaultBranch: GitBranchRef = { type: 'remote', remote: originRemote, branch: 'main' };

    expect(resolveInitialBaseBranch(branches, defaultBranch, 'upstream')).toEqual({
      type: 'remote',
      remote: upstreamRemote,
      branch: 'main',
    });
  });

  it('uses the repository default branch when it is a remote ref', () => {
    const branches: GitBranchRef[] = [{ type: 'remote', remote: originRemote, branch: 'main' }];
    const defaultBranch: GitBranchRef = { type: 'remote', remote: originRemote, branch: 'main' };

    expect(resolveInitialBaseBranch(branches, defaultBranch, 'origin')).toEqual({
      type: 'remote',
      remote: originRemote,
      branch: 'main',
    });
  });

  it('returns undefined when no default branch exists', () => {
    const branches: GitBranchRef[] = [{ type: 'remote', remote: originRemote, branch: 'main' }];

    expect(resolveInitialBaseBranch(branches, undefined, 'origin')).toBeUndefined();
  });

  it('uses the target remote when the repository default is a local branch', () => {
    const localDefault: GitBranchRef = { type: 'local', branch: 'main' };
    const branches: GitBranchRef[] = [
      localDefault,
      { type: 'remote', remote: originRemote, branch: 'main' },
      { type: 'remote', remote: upstreamRemote, branch: 'main' },
    ];

    expect(resolveInitialBaseBranch(branches, localDefault, 'origin')).toEqual({
      type: 'remote',
      remote: originRemote,
      branch: 'main',
    });
  });

  it('returns undefined when the target remote has no matching default branch', () => {
    const localDefault: GitBranchRef = { type: 'local', branch: 'main' };
    const branches: GitBranchRef[] = [
      localDefault,
      { type: 'remote', remote: upstreamRemote, branch: 'main' },
    ];

    expect(resolveInitialBaseBranch(branches, localDefault, 'origin')).toBeUndefined();
  });
});
