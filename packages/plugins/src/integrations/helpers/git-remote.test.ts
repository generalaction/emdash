import { describe, expect, it } from 'vitest';
import { parseGitRemoteUrl } from './git-remote';

describe('parseGitRemoteUrl', () => {
  it('parses scp-like remotes', () => {
    expect(parseGitRemoteUrl('git@gitlab.com:group/repo.git')).toEqual({
      host: 'gitlab.com',
      slug: 'group/repo',
    });
  });

  it('parses scp-like remotes without a user', () => {
    expect(parseGitRemoteUrl('gitlab.com:group/repo.git')).toEqual({
      host: 'gitlab.com',
      slug: 'group/repo',
    });
  });

  it('parses ssh remotes', () => {
    expect(parseGitRemoteUrl('ssh://git@gitlab.example.com/group/repo.git')).toEqual({
      host: 'gitlab.example.com',
      slug: 'group/repo',
    });
  });

  it('parses ssh remotes with ports', () => {
    expect(parseGitRemoteUrl('ssh://git@gitlab.example.com:2222/group/repo.git')).toEqual({
      host: 'gitlab.example.com',
      slug: 'group/repo',
    });
  });

  it('parses https remotes', () => {
    expect(parseGitRemoteUrl('https://forgejo.example.com/org/repo.git')).toEqual({
      host: 'forgejo.example.com',
      slug: 'org/repo',
    });
  });

  it('parses nested group slugs', () => {
    expect(parseGitRemoteUrl('https://gitlab.example.com/group/subgroup/repo.git')).toEqual({
      host: 'gitlab.example.com',
      slug: 'group/subgroup/repo',
    });
  });

  it('returns null for invalid remotes', () => {
    expect(parseGitRemoteUrl('')).toBeNull();
    expect(parseGitRemoteUrl('not-a-remote')).toBeNull();
  });

  it.each([
    'C:/repos/owner/repo',
    'C:\\repos\\owner\\repo',
    './owner:x/repo/sub',
    '/srv/git:x/repo/sub',
    'ext::ssh host /owner/repo',
  ])('does not read the local path or remote helper %s as a host', (remote) => {
    expect(parseGitRemoteUrl(remote)).toBeNull();
  });
});
