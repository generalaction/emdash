import type * as ChildProcessModule from 'node:child_process';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createExecFileSshConfigRunner,
  parseSshGOutput,
  resolveAgentSocketFromSshConfig,
  resolveIdentityAgentFromSshConfig,
  resolveSshConfig,
} from './resolve-ssh-config';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcessModule>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

describe('parseSshGOutput', () => {
  it('parses effective OpenSSH config output including repeated and none values', () => {
    const config = parseSshGOutput(`
hostname 10.0.0.5
user deploy
port 2222
identityfile ~/.ssh/id_ed25519
identityfile ~/.ssh/id_rsa
identityagent none
identitiesonly yes
proxycommand none
proxyjump bastion.example.com
forwardagent yes
forwardagent /tmp/agent.sock
connecttimeout 17
serveraliveinterval 60
serveralivecountmax 2
`);

    expect(config).toEqual({
      hostname: '10.0.0.5',
      user: 'deploy',
      port: 2222,
      identityFile: ['~/.ssh/id_ed25519', '~/.ssh/id_rsa'],
      identityAgent: undefined,
      identityAgentDisabled: true,
      identitiesOnly: true,
      proxyCommand: undefined,
      proxyJump: 'bastion.example.com',
      forwardAgent: true,
      forwardAgentValue: '/tmp/agent.sock',
      connectTimeout: 17,
      serverAliveInterval: 60,
      serverAliveCountMax: 2,
    });
  });

  it.each([
    ['inet', 'inet'],
    ['inet6', 'inet6'],
    ['any', undefined],
  ])('parses AddressFamily %s', (value, expected) => {
    const config = parseSshGOutput(`hostname h.example\naddressfamily ${value}\n`);
    expect(config.addressFamily).toBe(expected);
    expect('addressFamily' in config).toBe(expected !== undefined);
  });
});

describe('parseSshGOutput known hosts options', () => {
  it('exposes HostKeyAlias and the known_hosts file lists when present', () => {
    expect(
      parseSshGOutput(`
hostname 10.0.0.5
hostkeyalias bastion
userknownhostsfile ~/.ssh/known_hosts ~/.ssh/known_hosts2
globalknownhostsfile none
`)
    ).toMatchObject({
      hostKeyAlias: 'bastion',
      userKnownHostsFile: ['~/.ssh/known_hosts', '~/.ssh/known_hosts2'],
      globalKnownHostsFile: [],
    });
    expect(parseSshGOutput('hostname 10.0.0.5\n')).not.toHaveProperty('userKnownHostsFile');
  });

  it('keeps a space inside a known_hosts path instead of splitting the path there', () => {
    // ssh -G prints the list unquoted, and a home directory with a space is common on Windows.
    // Split there, the real file is never read and every host looks like a first sighting.
    expect(
      parseSshGOutput(
        'userknownhostsfile /home/Jane Doe/.ssh/known_hosts /home/Jane Doe/.ssh/known_hosts2\n'
      ).userKnownHostsFile
    ).toEqual(['/home/Jane Doe/.ssh/known_hosts', '/home/Jane Doe/.ssh/known_hosts2']);
    expect(
      parseSshGOutput(
        [
          'userknownhostsfile C:\\Users\\Jane Doe/.ssh/known_hosts ~/.ssh/known hosts 2',
          'globalknownhostsfile __PROGRAMDATA__\\ssh/ssh_known_hosts __PROGRAMDATA__\\ssh/ssh_known_hosts2',
        ].join('\n')
      )
    ).toMatchObject({
      userKnownHostsFile: ['C:\\Users\\Jane Doe/.ssh/known_hosts', '~/.ssh/known hosts 2'],
      globalKnownHostsFile: [
        '__PROGRAMDATA__\\ssh/ssh_known_hosts',
        '__PROGRAMDATA__\\ssh/ssh_known_hosts2',
      ],
    });
  });

  it('splits known_hosts paths that are relative to the working directory', () => {
    // OpenSSH prints these as written. Joined into one name, neither file would be read.
    expect(parseSshGOutput('userknownhostsfile hosts_a hosts_b\n').userKnownHostsFile).toEqual([
      'hosts_a',
      'hosts_b',
    ]);
    expect(
      parseSshGOutput('userknownhostsfile hosts_a /home/Jane Doe/.ssh/known_hosts\n')
        .userKnownHostsFile
    ).toEqual(['hosts_a', '/home/Jane Doe/.ssh/known_hosts']);
  });
});

describe('resolveSshConfig', () => {
  it('keeps the error code when ssh cannot be started', async () => {
    await expect(
      resolveSshConfig('corp-dev', { sshPath: '/nonexistent/emdash-test/ssh' })
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects aliases that could be interpreted as ssh options', async () => {
    await expect(resolveSshConfig('-F/tmp/config')).rejects.toThrow('Invalid SSH config alias');
    await expect(resolveSshConfig('--')).rejects.toThrow('Invalid SSH config alias');
  });

  it('executes ssh -G for the selected alias and throws stderr on failure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-g-'));
    const sshPath = join(dir, 'ssh');
    await writeFile(
      sshPath,
      `#!/bin/sh
if [ "$1" = "-G" ] && [ "$2" = "corp-dev" ]; then
  printf '%s\\n' 'hostname dev.internal' 'user alice' 'port 22'
  exit 0
fi
printf '%s\\n' 'missing alias' >&2
exit 255
`
    );
    await chmod(sshPath, 0o755);

    await expect(resolveSshConfig('corp-dev', { sshPath })).resolves.toMatchObject({
      hostname: 'dev.internal',
      user: 'alice',
      port: 22,
    });
    await expect(resolveSshConfig('unknown', { sshPath })).rejects.toThrow('missing alias');
  });

  it('times out ssh -G so Match exec cannot hang callers indefinitely', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-g-timeout-'));
    const sshPath = join(dir, 'ssh');
    await writeFile(
      sshPath,
      `#!/bin/sh
sleep 2
`
    );
    await chmod(sshPath, 0o755);

    await expect(resolveSshConfig('corp-dev', { sshPath, timeoutMs: 50 })).rejects.toThrow(
      'ssh -G timed out after 50ms'
    );
  });

  it('bounds ssh -G output with maxBuffer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-g-max-buffer-'));
    const sshPath = join(dir, 'ssh');
    await writeFile(
      sshPath,
      `#!/bin/sh
printf '%0600d\\n' 0
`
    );
    await chmod(sshPath, 0o755);

    await expect(resolveSshConfig('corp-dev', { sshPath, maxBuffer: 128 })).rejects.toThrow(
      /maxBuffer|stdout maxBuffer length exceeded/
    );
  });

  it('can resolve a real OpenSSH config file through an injected runner', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-config-'));
    const configPath = join(dir, 'config');
    await writeFile(
      configPath,
      `
Host corp-*
  User inherited
  ForwardAgent yes

Host corp-dev
  HostName dev.internal
  Port 2201
  IdentityAgent none
  ProxyJump bastion
`
    );

    const runner = createExecFileSshConfigRunner({ extraArgs: ['-F', configPath] });
    await expect(resolveSshConfig('corp-dev', { runner })).resolves.toMatchObject({
      hostname: 'dev.internal',
      user: 'inherited',
      port: 2201,
      identityAgent: undefined,
      identityAgentDisabled: true,
      proxyJump: 'bastion',
      forwardAgent: true,
    });
    await expect(
      resolveIdentityAgentFromSshConfig('corp-dev', { runner })
    ).resolves.toBeUndefined();
    await expect(resolveAgentSocketFromSshConfig('corp-dev', { runner })).resolves.toEqual({
      kind: 'disabled',
    });
  });

  it('expands IdentityAgent environment variable values when resolving agent sockets', async () => {
    await expect(
      resolveAgentSocketFromSshConfig('corp-dev', {
        env: { WORK_AGENT: '/tmp/work-agent.sock' },
        runner: async () => ({
          stdout: `
hostname dev.internal
user alice
port 22
identityagent $WORK_AGENT
`,
          stderr: '',
        }),
      })
    ).resolves.toEqual({ kind: 'socket', path: '/tmp/work-agent.sock' });

    await expect(
      resolveAgentSocketFromSshConfig('corp-dev', {
        env: { SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
        runner: async () => ({
          stdout: `
hostname dev.internal
user alice
port 22
identityagent SSH_AUTH_SOCK
`,
          stderr: '',
        }),
      })
    ).resolves.toEqual({ kind: 'socket', path: '/tmp/default-agent.sock' });

    await expect(
      resolveAgentSocketFromSshConfig('corp-dev', {
        env: {},
        runner: async () => ({
          stdout: `
hostname dev.internal
user alice
port 22
identityagent \${MISSING_AGENT}
`,
          stderr: '',
        }),
      })
    ).resolves.toEqual({ kind: 'unset' });
  });
});

describe('createExecFileSshConfigRunner', () => {
  it('resolves config without a Windows console window', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-config-hidden-'));
    const sshPath = join(dir, 'ssh');
    await writeFile(sshPath, '#!/bin/sh\nprintf "hostname dev.internal\\n"\n');
    await chmod(sshPath, 0o755);
    vi.mocked(execFile).mockClear();

    await expect(createExecFileSshConfigRunner({ sshPath })('corp-dev')).resolves.toMatchObject({
      stdout: 'hostname dev.internal\n',
    });
    expect(vi.mocked(execFile)).toHaveBeenCalledWith(
      sshPath,
      ['-G', 'corp-dev'],
      expect.objectContaining({ windowsHide: true }),
      expect.any(Function)
    );
  });
});
