import { describe, expect, it } from 'vitest';
import { resolveInstanceRemote, resolveRemoteRepository } from './repository-remote';

const instanceUrl = 'https://forgejo.example.com';

describe('resolveInstanceRemote', () => {
  it('parses a remote on the configured instance', () => {
    expect(
      resolveInstanceRemote(
        'https://forgejo.example.com/group/sub/repo.git',
        instanceUrl,
        'Forgejo'
      )
    ).toEqual({
      success: true,
      data: { host: 'forgejo.example.com', slug: 'group/sub/repo' },
    });
  });

  it('parses SSH remotes with a port', () => {
    expect(
      resolveInstanceRemote(
        'ssh://git@forgejo.example.com:2222/org/repo.git',
        instanceUrl,
        'Forgejo'
      )
    ).toEqual({ success: true, data: { host: 'forgejo.example.com', slug: 'org/repo' } });
  });

  it('parses scp-like remotes', () => {
    expect(
      resolveInstanceRemote('git@forgejo.example.com:org/repo.git', instanceUrl, 'Forgejo')
    ).toEqual({ success: true, data: { host: 'forgejo.example.com', slug: 'org/repo' } });
  });

  it('preserves nested groups and normalizes www.github.com', () => {
    expect(
      resolveInstanceRemote(
        'https://forgejo.example.com/group/sub/repo.git',
        instanceUrl,
        'Forgejo'
      )
    ).toEqual({ success: true, data: { host: 'forgejo.example.com', slug: 'group/sub/repo' } });
    expect(
      resolveInstanceRemote('https://www.github.com/org/repo.git', 'https://github.com', 'GitHub')
    ).toEqual({ success: true, data: { host: 'github.com', slug: 'org/repo' } });
  });

  it('requires a repository URL', () => {
    expect(resolveInstanceRemote(undefined, instanceUrl, 'Forgejo')).toEqual({
      success: false,
      error: { type: 'invalid_input', message: 'Repository URL is required.' },
    });
    expect(resolveInstanceRemote('   ', instanceUrl, 'Forgejo')).toEqual({
      success: false,
      error: { type: 'invalid_input', message: 'Repository URL is required.' },
    });
  });

  it('requires a parseable repository URL', () => {
    expect(resolveInstanceRemote('not-a-remote', instanceUrl, 'Forgejo')).toEqual({
      success: false,
      error: { type: 'invalid_input', message: 'Unable to parse repository URL.' },
    });
  });

  it('requires the remote host to match the configured instance', () => {
    expect(
      resolveInstanceRemote('https://other.example.com/org/repo.git', instanceUrl, 'Forgejo')
    ).toEqual({
      success: false,
      error: {
        type: 'unsupported_host',
        message:
          'Git remote host "other.example.com" does not match configured Forgejo instance "forgejo.example.com".',
      },
    });
  });

  it('rejects an invalid instance URL', () => {
    expect(
      resolveInstanceRemote('https://forgejo.example.com/org/repo.git', 'not a url', 'Forgejo')
    ).toEqual({
      success: false,
      error: { type: 'invalid_input', message: 'A valid Forgejo instance URL is required.' },
    });
  });

  it('parses a remote on an instance with a non-default port (#3395)', () => {
    expect(
      resolveInstanceRemote(
        'http://192.0.2.10:3100/owner/repo.git',
        'http://192.0.2.10:3100',
        'Forgejo'
      )
    ).toEqual({
      success: true,
      data: { host: '192.0.2.10:3100', slug: 'owner/repo' },
    });
    expect(
      resolveRemoteRepository(
        'http://192.0.2.10:3100/owner/repo.git',
        'http://192.0.2.10:3100',
        'Forgejo'
      )
    ).toEqual({
      success: true,
      data: { owner: 'owner', repo: 'repo', slug: 'owner/repo' },
    });
  });

  it('strips the instance path prefix from HTTP remotes', () => {
    expect(
      resolveInstanceRemote('https://h/gitlab/g/s/p.git', 'https://h/gitlab', 'GitLab')
    ).toEqual({
      success: true,
      data: { host: 'h', slug: 'g/s/p' },
    });
    expect(resolveInstanceRemote('git@h:g/s/p.git', 'https://h/gitlab', 'GitLab')).toEqual({
      success: true,
      data: { host: 'h', slug: 'g/s/p' },
    });
  });

  it('strips the instance path prefix whatever the remote scheme', () => {
    expect(
      resolveInstanceRemote('https://h:8080/gitlab/g/p.git', 'http://h:8080/gitlab', 'GitLab')
    ).toEqual({ success: true, data: { host: 'h:8080', slug: 'g/p' } });
    expect(resolveInstanceRemote('http://h/gitlab/g/p.git', 'https://h/gitlab', 'GitLab')).toEqual({
      success: true,
      data: { host: 'h', slug: 'g/p' },
    });
    expect(
      resolveInstanceRemote('https://h:8443/gitlab/g/p.git', 'http://h/gitlab', 'GitLab')
    ).toMatchObject({ success: false, error: { type: 'unsupported_host' } });
  });
});

describe('resolveRemoteRepository', () => {
  it('resolves an owner/repo repository from an HTTPS remote', () => {
    expect(
      resolveRemoteRepository('https://forgejo.example.com/org/repo.git', instanceUrl, 'Forgejo')
    ).toEqual({
      success: true,
      data: { owner: 'org', repo: 'repo', slug: 'org/repo' },
    });
  });

  it('resolves an owner/repo repository from an scp-like SSH remote', () => {
    expect(
      resolveRemoteRepository('git@forgejo.example.com:org/repo.git', instanceUrl, 'Forgejo')
    ).toEqual({
      success: true,
      data: { owner: 'org', repo: 'repo', slug: 'org/repo' },
    });
  });

  it('rejects nested repository slugs', () => {
    expect(
      resolveRemoteRepository(
        'https://forgejo.example.com/org/team/repo.git',
        instanceUrl,
        'Forgejo'
      )
    ).toEqual({
      success: false,
      error: { type: 'invalid_input', message: 'Unable to extract owner/repo from remote URL.' },
    });
  });
});
