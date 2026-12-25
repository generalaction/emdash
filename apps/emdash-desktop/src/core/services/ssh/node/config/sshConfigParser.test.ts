import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  findSshConfigHostByHostName,
  parseSshConfigContent,
  parseSshConfigFileAt,
} from './sshConfigParser';

describe('parseSshConfigContent', () => {
  it('lists concrete SSH config aliases with proxy and forwarding preview fields', () => {
    const hosts = parseSshConfigContent(`
Host *.internal
  ProxyJump ignored

Host corp-dev corp-dev-alt
  HostName dev.internal
  User alice
  Port 2222
  IdentityFile ~/.ssh/dev_ed25519
  IdentityAgent "~/.1password/agent.sock"
  ProxyCommand cloudflared access ssh --hostname %h
  ForwardAgent $SSH_AUTH_SOCK

Host plain
  HostName plain.example.com
  ProxyJump bastion.example.com
  ForwardAgent no
`);

    expect(hosts).toEqual([
      {
        host: 'corp-dev',
        hostname: 'dev.internal',
        user: 'alice',
        port: 2222,
        identityFile: expect.stringContaining('/.ssh/dev_ed25519'),
        identityAgent: expect.stringContaining('/.1password/agent.sock'),
        proxyCommand: 'cloudflared access ssh --hostname %h',
        forwardAgent: true,
        forwardAgentValue: '$SSH_AUTH_SOCK',
      },
      {
        host: 'corp-dev-alt',
        hostname: 'dev.internal',
        user: 'alice',
        port: 2222,
        identityFile: expect.stringContaining('/.ssh/dev_ed25519'),
        identityAgent: expect.stringContaining('/.1password/agent.sock'),
        proxyCommand: 'cloudflared access ssh --hostname %h',
        forwardAgent: true,
        forwardAgentValue: '$SSH_AUTH_SOCK',
      },
      {
        host: 'plain',
        hostname: 'plain.example.com',
        proxyJump: 'bastion.example.com',
        forwardAgent: false,
      },
    ]);
  });

  it('does not apply Match block settings to the preceding host', () => {
    const hosts = parseSshConfigContent(`
Host work
  HostName work.example.com
  User me

Match originalhost bastion
  HostName bastion.internal
  User admin

Host other
  HostName other.example.com
`);

    expect(hosts).toEqual([
      { host: 'work', hostname: 'work.example.com', user: 'me' },
      { host: 'other', hostname: 'other.example.com' },
    ]);
  });

  it('reads options written as Keyword=value', () => {
    const hosts = parseSshConfigContent(`
Host = build
  HostName=build.example.com
  User = ci
  Port=2222
  ProxyCommand=nc -x proxy=1 %h %p
`);

    expect(hosts).toEqual([
      {
        host: 'build',
        hostname: 'build.example.com',
        user: 'ci',
        port: 2222,
        proxyCommand: 'nc -x proxy=1 %h %p',
      },
    ]);
  });

  it('ignores trailing comments the way ssh does', () => {
    const hosts = parseSshConfigContent(`
Host work # laptop
  HostName 10.0.0.1 # office
  User alice\t# me
  Port 2222 #alt
  IdentityFile "~/.ssh/my #key" # quoted
  ProxyCommand nc %h %p # kept

Match originalhost bastion # jump box
  User admin

Host tagged
  User a#b
  HostName=10.0.0.2 # office
  IdentityFile '~/.ssh/team #2' # quoted

Host spaced
  User a\\ #b # escaped space
`);

    expect(hosts).toEqual([
      {
        host: 'work',
        hostname: '10.0.0.1',
        user: 'alice',
        port: 2222,
        identityFile: expect.stringMatching(/\/\.ssh\/my #key$/),
        proxyCommand: 'nc %h %p # kept',
      },
      {
        host: 'tagged',
        hostname: '10.0.0.2',
        user: 'a#b',
        identityFile: expect.stringMatching(/\/\.ssh\/team #2$/),
      },
      { host: 'spaced', user: 'a\\ #b' },
    ]);
  });

  it('ends the host block at a Host line whose patterns are all commented out', () => {
    const hosts = parseSshConfigContent(`
Host work
  HostName work.internal
  User me

Host # old-box
  HostName old.internal
  User root
`);

    expect(hosts).toEqual([{ host: 'work', hostname: 'work.internal', user: 'me' }]);
  });

  it('does not list negated Host patterns', () => {
    const hosts = parseSshConfigContent(`
Host * !github.com
  User bob

Host work !work2
  HostName work.internal
`);

    expect(hosts).toEqual([{ host: 'work', hostname: 'work.internal' }]);
  });

  it('keeps aliases without an explicit user so ssh -G can resolve them later', () => {
    const hosts = parseSshConfigContent(`
Host corp-dev
  HostName dev.internal
  ProxyJump bastion
`);

    expect(hosts).toEqual([
      {
        host: 'corp-dev',
        hostname: 'dev.internal',
        proxyJump: 'bastion',
      },
    ]);
  });

  it('matches HostName previews case-insensitively for legacy fallback', () => {
    expect(
      findSshConfigHostByHostName(
        [
          {
            host: 'corp-dev',
            hostname: 'dev.internal',
          },
        ],
        'DEV.INTERNAL'
      )
    ).toEqual({
      host: 'corp-dev',
      hostname: 'dev.internal',
    });
  });

  it('lists aliases from included SSH config files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-config-'));
    await mkdir(join(dir, 'conf.d'));
    await writeFile(
      join(dir, 'config'),
      `
Host root-alias
  HostName root.internal

Include conf.d/*.conf
`,
      'utf-8'
    );
    await writeFile(
      join(dir, 'conf.d', 'team.conf'),
      `
Host included-alias
  HostName included.internal
  User alice
`,
      'utf-8'
    );

    expect(await parseSshConfigFileAt(join(dir, 'config'))).toEqual([
      {
        host: 'root-alias',
        hostname: 'root.internal',
      },
      {
        host: 'included-alias',
        hostname: 'included.internal',
        user: 'alice',
      },
    ]);
  });

  it('resolves relative Include paths inside included files from ~/.ssh', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-config-nested-'));
    await mkdir(join(dir, 'conf.d'));
    await writeFile(join(dir, 'config'), 'Include conf.d/outer.conf\n', 'utf-8');
    await writeFile(join(dir, 'conf.d', 'outer.conf'), 'Include nested.conf\n', 'utf-8');
    await writeFile(
      join(dir, 'nested.conf'),
      'Host nested-alias\n  HostName nested.internal\n',
      'utf-8'
    );

    await expect(parseSshConfigFileAt(join(dir, 'config'))).resolves.toEqual([
      { host: 'nested-alias', hostname: 'nested.internal' },
    ]);
  });

  it('keeps the first HostName, User, and Port in a host block', () => {
    expect(
      parseSshConfigContent(`
Host work
  HostName first.internal
  HostName second.internal
  User first-user
  User second-user
  Port 2201
  Port 2202
`)
    ).toEqual([
      { host: 'work', hostname: 'first.internal', user: 'first-user', port: 2201 },
    ]);
  });

  it('applies the same included snippet at each Include occurrence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-config-repeat-'));
    await writeFile(
      join(dir, 'shared.conf'),
      `
  User shared
  IdentityAgent ~/.ssh/shared-agent.sock
`,
      'utf-8'
    );
    await writeFile(
      join(dir, 'config'),
      `
Host first
  HostName first.internal
  Include shared.conf

Host second
  HostName second.internal
  Include shared.conf
`,
      'utf-8'
    );

    expect(await parseSshConfigFileAt(join(dir, 'config'))).toEqual([
      {
        host: 'first',
        hostname: 'first.internal',
        user: 'shared',
        identityAgent: expect.stringContaining('/.ssh/shared-agent.sock'),
      },
      {
        host: 'second',
        hostname: 'second.internal',
        user: 'shared',
        identityAgent: expect.stringContaining('/.ssh/shared-agent.sock'),
      },
    ]);
  });

  it('ignores a trailing comment on an Include line', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-config-comment-'));
    await writeFile(join(dir, 'config'), 'Include work.conf # home.conf\n', 'utf-8');
    await writeFile(join(dir, 'work.conf'), 'Host work-alias\n  HostName work.internal\n', 'utf-8');
    await writeFile(join(dir, 'home.conf'), 'Host home-alias\n  HostName home.internal\n', 'utf-8');

    expect(await parseSshConfigFileAt(join(dir, 'config'))).toEqual([
      {
        host: 'work-alias',
        hostname: 'work.internal',
      },
    ]);
  });
});
