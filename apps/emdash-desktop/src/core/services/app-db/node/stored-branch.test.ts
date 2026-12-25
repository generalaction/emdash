import { describe, expect, it } from 'vitest';
import type { GitBranchRef } from '@core/primitives/git/api';
import { toStoredBranch } from './stored-branch';

describe('stored-branch', () => {
  it('serializes local branches', () => {
    const branch: GitBranchRef = { type: 'local', branch: 'main' };
    const persisted = toStoredBranch(branch);
    expect(persisted).toBe(JSON.stringify({ type: 'local', branch: 'main' }));
  });

  it('serializes remote branches', () => {
    const branch: GitBranchRef = {
      type: 'remote',
      branch: 'main',
      remote: { name: 'origin', url: 'git@github.com:owner/repo.git' },
    };
    const persisted = toStoredBranch(branch);
    expect(persisted).toBe(
      JSON.stringify({
        type: 'remote',
        branch: 'main',
        remote: { name: 'origin', url: 'git@github.com:owner/repo.git' },
      })
    );
  });
});
