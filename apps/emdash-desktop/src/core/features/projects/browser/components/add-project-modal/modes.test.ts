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
    [' https://github.com/owner/repo/ ', 'repo'],
    // Only the colon after an scp-style host is a separator.
    ['ssh://git@example.com/projects/team:repo.git', 'team:repo'],
    ['ssh://git@example.com:2222/owner/repo.git', 'repo'],
    ['git@example.com:projects/team:repo.git', 'team:repo'],
    ['/srv/git/team:repo.git', 'team:repo'],
    // No repository yet, as while typing.
    ['', ''],
    [' ', ''],
    ['https:', ''],
    ['https://', ''],
    ['https://github.com', ''],
    ['https://github.com/', ''],
    ['http://example.com:8080/', ''],
    ['git@example.com:', ''],
  ])('reads the repository name of %j', (url, name) => {
    expect(extractRepoName(url)).toBe(name);
  });
});
