import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import {
  isGitHubDotComHost,
  parseRepositoryRef,
  parseRepositoryRefResult,
  repositoryUrlKey,
  splitNameWithOwner,
} from './repository-ref';

describe('parseRepositoryRef', () => {
  it('parses bare owner/repo only with an explicit default host', () => {
    expect(parseRepositoryRef('owner/repo')).toBeNull();
    expect(parseRepositoryRef('owner/repo', { defaultHost: 'github.com' })).toEqual({
      host: 'github.com',
      owner: 'owner',
      repo: 'repo',
      nameWithOwner: 'owner/repo',
      repositoryUrl: 'https://github.com/owner/repo',
    });
  });

  it('parses GitHub remotes to a canonical HTTPS URL', () => {
    const expected = {
      host: 'github.com',
      owner: 'owner',
      repo: 'repo',
      nameWithOwner: 'owner/repo',
      repositoryUrl: 'https://github.com/owner/repo',
    };

    expect(parseRepositoryRef('https://github.com/owner/repo')).toEqual(expected);
    expect(parseRepositoryRef('https://www.github.com/owner/repo.git')).toEqual(expected);
    expect(parseRepositoryRef('git@github.com:owner/repo.git')).toEqual(expected);
  });

  it('parses non-GitHub remotes structurally without asserting provider compatibility', () => {
    expect(parseRepositoryRef('git@gitlab.com:owner/repo.git')).toEqual({
      host: 'gitlab.com',
      owner: 'owner',
      repo: 'repo',
      nameWithOwner: 'owner/repo',
      repositoryUrl: 'https://gitlab.com/owner/repo',
    });
  });

  it('preserves HTTPS ports and ignores SSH ports for canonical URLs', () => {
    expect(parseRepositoryRef('https://ghe.example.com:8443/owner/repo.git')).toEqual({
      host: 'ghe.example.com:8443',
      owner: 'owner',
      repo: 'repo',
      nameWithOwner: 'owner/repo',
      repositoryUrl: 'https://ghe.example.com:8443/owner/repo',
    });

    expect(parseRepositoryRef('ssh://git@ghe.example.com:2222/owner/repo.git')).toEqual({
      host: 'ghe.example.com',
      owner: 'owner',
      repo: 'repo',
      nameWithOwner: 'owner/repo',
      repositoryUrl: 'https://ghe.example.com/owner/repo',
    });
  });

  it('preserves www prefixes for non-github.com hosts', () => {
    expect(parseRepositoryRef('https://www.ghe.example.com/owner/repo')?.host).toBe(
      'www.ghe.example.com'
    );
  });

  it('supports nested owners for non-GitHub forges', () => {
    expect(parseRepositoryRef('https://gitlab.com/group/subgroup/repo.git')).toEqual({
      host: 'gitlab.com',
      owner: 'group/subgroup',
      repo: 'repo',
      nameWithOwner: 'group/subgroup/repo',
      repositoryUrl: 'https://gitlab.com/group/subgroup/repo',
    });
  });

  it('returns null for malformed values', () => {
    expect(parseRepositoryRef('owner')).toBeNull();
    expect(parseRepositoryRef('')).toBeNull();
  });
});

describe('isGitHubDotComHost', () => {
  it('normalizes github.com host aliases', () => {
    expect(isGitHubDotComHost('github.com')).toBe(true);
    expect(isGitHubDotComHost('www.github.com')).toBe(true);
    expect(isGitHubDotComHost('ghe.example.com')).toBe(false);
  });
});

describe('splitNameWithOwner', () => {
  it('splits canonical owner/repo', () => {
    expect(splitNameWithOwner('owner/repo')).toEqual({ owner: 'owner', repo: 'repo' });
  });

  it('rejects URLs because callers must pass canonical owner/repo', () => {
    expect(() => splitNameWithOwner('https://github.com/owner/repo')).toThrow(
      'Invalid nameWithOwner'
    );
  });
});

describe('parseRepositoryRefResult', () => {
  it('returns a typed result for valid and invalid inputs', () => {
    expect(parseRepositoryRefResult('https://github.com/owner/repo')).toEqual({
      success: true,
      data: {
        host: 'github.com',
        owner: 'owner',
        repo: 'repo',
        nameWithOwner: 'owner/repo',
        repositoryUrl: 'https://github.com/owner/repo',
      },
    });

    expect(parseRepositoryRefResult('owner/repo')).toEqual({
      success: false,
      error: {
        type: 'invalid-repository-ref',
        input: 'owner/repo',
      },
    });
  });
});

describe('parseRepositoryRef remote URL forms', () => {
  it.each([
    ['https://github.com/owner/repo', 'github.com', 'owner/repo'],
    ['https://github.com/owner/repo.git', 'github.com', 'owner/repo'],
    ['https://github.com/owner/repo/', 'github.com', 'owner/repo'],
    ['https://github.com//owner///repo//', 'github.com', 'owner/repo'],
    ['  https://www.github.com/owner/repo.git  ', 'github.com', 'owner/repo'],
    [
      'http://gitlab.example.com:8443/group/sub/repo.git',
      'gitlab.example.com:8443',
      'group/sub/repo',
    ],
    ['ssh://git@github.com/owner/repo.git', 'github.com', 'owner/repo'],
    ['ssh://git@github.com:22/owner/repo/', 'github.com', 'owner/repo'],
    ['ssh://github.com//owner/repo', 'github.com', 'owner/repo'],
    ['git@github.com:owner/repo.git', 'github.com', 'owner/repo'],
    ['git@github.com:owner/repo', 'github.com', 'owner/repo'],
    ['git@github.com:/owner/repo/', 'github.com', 'owner/repo'],
    ['git@gitlab.com:group/sub/repo.git', 'gitlab.com', 'group/sub/repo'],
    // The user is optional: it can come from `User` in the SSH config.
    ['github.com:owner/repo.git', 'github.com', 'owner/repo'],
    ['gitlab.com:group/sub/repo', 'gitlab.com', 'group/sub/repo'],
    // Trailing slashes are trimmed before `.git` is stripped: `repo.git/` is `repo`.
    ['https://github.com/owner/repo.git/', 'github.com', 'owner/repo'],
    ['git@github.com:owner/repo.git/', 'github.com', 'owner/repo'],
  ])('parses %s', (input, host, nameWithOwner) => {
    expect(parseRepositoryRef(input)).toMatchObject({
      host,
      nameWithOwner,
      repositoryUrl: `https://${host}/${nameWithOwner}`,
    });
  });

  it.each([
    ['owner/repo', 'owner/repo'],
    ['owner/repo.git', 'owner/repo'],
    ['group/sub/repo', 'group/sub/repo'],
    ['owner/repo/', null],
    ['/owner/repo', null],
    ['owner', null],
    ['owner/repo?tab=x', null],
  ])('parses bare %s against the default host', (input, nameWithOwner) => {
    expect(parseRepositoryRef(input, { defaultHost: 'github.com' })?.nameWithOwner ?? null).toBe(
      nameWithOwner
    );
  });

  it.each([
    'https://github.com/',
    'https://github.com/owner',
    'git@github.com:',
    'git@h:///',
    '////',
    // Local paths and remote helpers also contain a colon.
    'C:/repos/owner/repo',
    'C:\\repos\\owner\\repo',
    './owner:x/repo/sub',
    '/srv/git:x/repo/sub',
    'ext::ssh host /owner/repo',
  ])('rejects %s', (input) => {
    expect(parseRepositoryRef(input)).toBeNull();
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it.each([
    ['scp', (slashes: string) => `git@github.com:a${slashes}b`],
    ['scp without a user', (slashes: string) => `github.com:a${slashes}b`],
    ['https', (slashes: string) => `https://github.com/a${slashes}b`],
  ])(
    'parses %s remotes with long slash runs in linear time',
    (_form, remote) => {
      expect(parseRepositoryRef(remote('/'.repeat(1_000)))?.nameWithOwner).toBe('a/b');
      const growth = measureGrowth((size) => parseRepositoryRef(remote('/'.repeat(size))), {
        size: 1_000,
      });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});

describe('repositoryUrlKey', () => {
  it.each([
    'https://github.com/GeneralAction/Emdash',
    'https://github.com/generalaction/emdash.GIT',
    'git@github.com:GeneralAction/Emdash.git',
    'http://www.github.com/generalaction/Emdash/',
  ])('keys %s like every other spelling', (url) => {
    expect(repositoryUrlKey(url)).toBe('https://github.com/generalaction/emdash');
  });

  it('keeps the spelling in parseRepositoryRef for display', () => {
    expect(parseRepositoryRef('https://github.com/GeneralAction/Emdash.GIT')).toMatchObject({
      owner: 'GeneralAction',
      repo: 'Emdash',
      repositoryUrl: 'https://github.com/GeneralAction/Emdash',
    });
  });

  it.each([
    ['git@ghe.test:Fork/Repo.git', 'ghe.test:8443', 'https://ghe.test:8443/fork/repo'],
    ['https://ghe.test:8443/fork/repo', 'ghe.test', 'https://ghe.test/fork/repo'],
    ['https://ghe.test/fork/repo', 'www.ghe.test', 'https://www.ghe.test/fork/repo'],
    ['https://ghe.test:8443/fork/repo', 'ghe.test:9443', 'https://ghe.test:8443/fork/repo'],
    ['https://other.test/fork/repo', 'ghe.test', 'https://other.test/fork/repo'],
    ['https://ghe.test.evil/fork/repo', 'ghe.test', 'https://ghe.test.evil/fork/repo'],
  ])('keys %s next to a repository on %s as %s', (url, aliasOf, key) => {
    expect(repositoryUrlKey(url, { aliasOf })).toBe(key);
  });

  it('returns null for input that names no repository', () => {
    expect(repositoryUrlKey('')).toBeNull();
    expect(repositoryUrlKey(undefined)).toBeNull();
    expect(repositoryUrlKey('https://github.com/only-owner')).toBeNull();
  });
});
