import { describe, expect, it } from 'vitest';
import {
  getPrNumber,
  normalizePullRequestUrl,
  pullRequestOwners,
  pullRequestWebUrl,
  recognizePullRequestUrl,
} from './repository';

describe('getPrNumber', () => {
  it('reads GitHub and GitLab identifiers', () => {
    expect(getPrNumber({ identifier: '#42' })).toBe(42);
    expect(getPrNumber({ identifier: '!42' })).toBe(42);
  });
});

describe('recognizePullRequestUrl', () => {
  it('recognizes the gh CLI convention (refs/pull/N/head + https remote)', () => {
    expect(
      recognizePullRequestUrl({
        mergeRef: 'refs/pull/123/head',
        remoteUrl: 'https://github.com/emdash/emdash.git',
      })
    ).toBe('https://github.com/emdash/emdash/pull/123');
  });

  it('normalizes scp-style ssh remotes to the canonical repository URL', () => {
    expect(
      recognizePullRequestUrl({
        mergeRef: 'refs/pull/7/head',
        remoteUrl: 'git@github.com:emdash/emdash.git',
      })
    ).toBe('https://github.com/emdash/emdash/pull/7');
  });

  it('folds the letter case and .GIT suffix of the remote', () => {
    expect(
      recognizePullRequestUrl({
        mergeRef: 'refs/pull/7/head',
        remoteUrl: 'https://github.com/GeneralAction/Emdash.GIT',
      })
    ).toBe('https://github.com/generalaction/emdash/pull/7');
  });

  it('returns null for ordinary branch mergeRefs', () => {
    expect(
      recognizePullRequestUrl({
        mergeRef: 'refs/heads/feature',
        remoteUrl: 'https://github.com/emdash/emdash',
      })
    ).toBeNull();
  });

  it('recognizes GitLab MR refs with nested groups', () => {
    expect(
      recognizePullRequestUrl({
        mergeRef: 'refs/merge-requests/9/head',
        remoteUrl: 'git@gitlab.com:group/subgroup/repo.git',
      })
    ).toBe('https://gitlab.com/group/subgroup/repo/-/merge_requests/9');
  });

  it('returns null without a resolvable remote URL', () => {
    expect(recognizePullRequestUrl({ mergeRef: 'refs/pull/1/head', remoteUrl: null })).toBeNull();
    expect(
      recognizePullRequestUrl({ mergeRef: 'refs/pull/1/head', remoteUrl: 'not a remote' })
    ).toBeNull();
    expect(recognizePullRequestUrl(null)).toBeNull();
  });

  it('rejects malformed pull numbers', () => {
    expect(
      recognizePullRequestUrl({
        mergeRef: 'refs/pull/12x/head',
        remoteUrl: 'https://github.com/emdash/emdash',
      })
    ).toBeNull();
  });
});

describe('normalizePullRequestUrl', () => {
  it.each([
    ['http://GHE.test/Org/Repo/pull/7', 'https://ghe.test/org/repo/pull/7'],
    [
      'https://gitlab.com/Group/Sub/Repo/-/merge_requests/9',
      'https://gitlab.com/group/sub/repo/-/merge_requests/9',
    ],
    ['not a request', 'not a request'],
  ])('keys %s as %s', (url, key) => {
    expect(normalizePullRequestUrl(url)).toBe(key);
  });
});

describe('what a person sees of a PR', () => {
  const pullRequest = {
    url: 'https://ghe.test/old-org/repo/pull/7',
    webUrl: 'http://ghe.test:8080/NewOrg/Repo/pull/7',
    repositoryUrl: 'https://ghe.test/old-org/repo',
    headRepositoryUrl: 'https://ghe.test/old-org/repo',
    author: null,
  };
  const author = {
    userId: '1',
    userName: 'ForkUser',
    displayName: null,
    avatarUrl: null,
    url: null,
    userCreatedAt: null,
    userUpdatedAt: null,
  };

  it('opens the provider page, and the key only when no page is known', () => {
    expect(pullRequestWebUrl(pullRequest)).toBe('http://ghe.test:8080/NewOrg/Repo/pull/7');
    expect(pullRequestWebUrl({ url: pullRequest.url })).toBe(pullRequest.url);
  });

  it('names owners as the provider spells them', () => {
    expect(pullRequestOwners(pullRequest)).toEqual({ base: 'NewOrg', head: 'NewOrg' });
    const fork = { ...pullRequest, headRepositoryUrl: 'https://ghe.test/forkuser/repo', author };
    expect(pullRequestOwners(fork)).toEqual({ base: 'NewOrg', head: 'ForkUser' });
    const organizationFork = { ...fork, headRepositoryUrl: 'https://ghe.test/fork-org/repo' };
    expect(pullRequestOwners(organizationFork).head).toBe('fork-org');
    expect(pullRequestOwners({ ...fork, headRepositoryUrl: '' }).head).toBe('ForkUser');
  });
});
