import { describe, expect, it } from 'vitest';
import { checkoutSelector, gitFilePath, repositorySelector } from './git';

describe('Git runtime client inputs', () => {
  it('creates structured selectors and portable file paths', () => {
    expect(repositorySelector('/repo').repository).toMatchObject({
      root: { kind: 'posix' },
      segments: ['repo'],
    });
    expect(checkoutSelector('/repo').checkout).toMatchObject({
      root: { kind: 'posix' },
      segments: ['repo'],
    });
    expect(gitFilePath('src\\file.ts')).toBe('src/file.ts');
  });
});
