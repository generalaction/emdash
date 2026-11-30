import { describe, expect, it } from 'vitest';
import { fetchPrForReviewOptionsSchema } from './repository/schemas';
import { cloneRepositoryJobInputSchema, safeGitRemoteUrlSchema } from './schemas';

const validTargetPath = { root: { kind: 'posix' as const }, segments: ['repository'] };

function validReviewOptions(headRepositoryUrl: string) {
  return {
    prNumber: 1,
    headRefName: 'feature/review',
    headRepositoryUrl,
    localBranch: 'review/1',
    isFork: true,
    configuredRemote: 'origin',
  };
}

describe('safeGitRemoteUrlSchema', () => {
  it.each([
    'https://example.com/owner/repository.git',
    'ssh://git@example.com/owner/repository.git',
    'git@example.com:owner/repository.git',
    'file:///tmp/repository.git',
    '/tmp/repository.git',
    './repository.git',
    'C:\\repositories\\repository.git',
    '\\\\server\\share\\repository.git',
  ])('accepts %s', (url) => {
    expect(safeGitRemoteUrlSchema.safeParse(url).success).toBe(true);
    expect(
      cloneRepositoryJobInputSchema.safeParse({ repositoryUrl: url, targetPath: validTargetPath })
        .success
    ).toBe(true);
    expect(fetchPrForReviewOptionsSchema.safeParse(validReviewOptions(url)).success).toBe(true);
  });

  it.each(['-https://example.com/repository.git', '-repository.git', ''])('rejects %s', (url) => {
    expect(safeGitRemoteUrlSchema.safeParse(url).success).toBe(false);
    expect(
      cloneRepositoryJobInputSchema.safeParse({ repositoryUrl: url, targetPath: validTargetPath })
        .success
    ).toBe(false);
    expect(fetchPrForReviewOptionsSchema.safeParse(validReviewOptions(url)).success).toBe(false);
  });
});
