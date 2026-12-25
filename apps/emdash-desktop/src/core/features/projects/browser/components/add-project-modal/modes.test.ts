import { describe, expect, it } from 'vitest';
import { extractRepoName } from './modes';

describe('extractRepoName', () => {
  it.each([
    ['https://github.com/owner/repo', 'repo'],
    ['https://github.com/owner/repo.git', 'repo'],
    ['git@github.com:owner/repo.git', 'repo'],
    ['https://github.com/owner/repo/', 'repo'],
    ['https://github.com/owner/repo.git/', 'repo'],
    ['git@example.com:repo.git', 'repo'],
    ['', ''],
  ])('reads the repository name of %j', (url, name) => {
    expect(extractRepoName(url)).toBe(name);
  });
});
