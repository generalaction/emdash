import type * as ChildProcessModule from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  createExecFileSshConfigRunner,
  expandAgentSocketValue,
  parseSshGOutput,
  splitKnownHostsFileList,
  resolveAgentSocketFromResolved,
  resolveSshConfig,
  resolveWindowsSshExecutable,
} from './resolve-ssh-config';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcessModule>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const hasSsh = spawnSync('ssh', ['-V'], { stdio: 'ignore' }).error === undefined;

describe('expandAgentSocketValue', () => {
  it.each([
    ['SSH_AUTH_SOCK', { SSH_AUTH_SOCK: '/tmp/default.sock' }, '/tmp/default.sock'],
    ['$WORK_AGENT', { WORK_AGENT: '/tmp/work.sock' }, '/tmp/work.sock'],
    ['${WORK_AGENT}', { WORK_AGENT: '/tmp/work.sock' }, '/tmp/work.sock'],
    ['${MISSING_AGENT}', {}, undefined],
    ['/tmp/literal.sock', {}, '/tmp/literal.sock'],
  ])('expands %s', (value, env, expected) => {
    expect(expandAgentSocketValue(value, env)).toBe(expected);
  });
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

  it('reads the known_hosts lists with the split rule', () => {
    expect(
      parseSshGOutput(
        [
          'userknownhostsfile C:\\Users\\Jane Doe/.ssh/known_hosts C:\\Users\\Jane Doe/.ssh/known_hosts2',
          'globalknownhostsfile __PROGRAMDATA__\\ssh/ssh_known_hosts __PROGRAMDATA__\\ssh/ssh_known_hosts2',
        ].join('\n')
      )
    ).toMatchObject({
      userKnownHostsFile: [
        'C:\\Users\\Jane Doe/.ssh/known_hosts',
        'C:\\Users\\Jane Doe/.ssh/known_hosts2',
      ],
      globalKnownHostsFile: [
        '__PROGRAMDATA__\\ssh/ssh_known_hosts',
        '__PROGRAMDATA__\\ssh/ssh_known_hosts2',
      ],
    });
  });
});

describe('splitKnownHostsFileList', () => {
  const oneDrive = 'C:\\Users\\Mary Jane\\OneDrive - Acme Corp\\My SSH Keys';
  // [what ssh -G printed, the paths the rule reads]
  it.each<[string, string, string[]]>([
    [
      'the default list',
      '/home/u/.ssh/known_hosts /home/u/.ssh/known_hosts2',
      ['/home/u/.ssh/known_hosts', '/home/u/.ssh/known_hosts2'],
    ],
    [
      'a Linux home with a space',
      '/home/Jane Doe/.ssh/known_hosts /home/Jane Doe/.ssh/known_hosts2',
      ['/home/Jane Doe/.ssh/known_hosts', '/home/Jane Doe/.ssh/known_hosts2'],
    ],
    [
      'a macOS home with a space',
      '/Users/Jane Doe/.ssh/known_hosts /Users/Jane Doe/.ssh/known_hosts2',
      ['/Users/Jane Doe/.ssh/known_hosts', '/Users/Jane Doe/.ssh/known_hosts2'],
    ],
    [
      'a Windows home with a space',
      'C:\\Users\\Jane Doe/.ssh/known_hosts C:\\Users\\Jane Doe/.ssh/known_hosts2',
      ['C:\\Users\\Jane Doe/.ssh/known_hosts', 'C:\\Users\\Jane Doe/.ssh/known_hosts2'],
    ],
    [
      'two files under OneDrive',
      `${oneDrive}\\known_hosts ${oneDrive}\\known_hosts2`,
      [`${oneDrive}\\known_hosts`, `${oneDrive}\\known_hosts2`],
    ],
    [
      'one file with many spaces',
      '/srv/a b c d e f g h i j k l m n o p/known_hosts',
      ['/srv/a b c d e f g h i j k l m n o p/known_hosts'],
    ],
    ['/dev/null', '/dev/null', ['/dev/null']],
    ['none', 'none', []],
    ['none as one of several words', '/a/none none', ['/a/none none']],
    [
      'Windows backslashes',
      'C:\\ssh\\known_hosts D:\\keys\\kh',
      ['C:\\ssh\\known_hosts', 'D:\\keys\\kh'],
    ],
    [
      'Windows forward slashes',
      'C:/ssh/known_hosts d:/keys/kh',
      ['C:/ssh/known_hosts', 'd:/keys/kh'],
    ],
    [
      'a Windows share',
      '\\\\server\\share\\known hosts \\\\server\\b',
      ['\\\\server\\share\\known hosts', '\\\\server\\b'],
    ],
    // The review's cases: a relative path continues the previous path, and a space directly
    // followed by `/`, `~` or a drive letter starts a new one. Both are the stated limit.
    [
      'a relative file after an absolute one',
      '/home/u/.ssh/known_hosts relative_kh',
      ['/home/u/.ssh/known_hosts relative_kh'],
    ],
    ['a relative path with a space', 'my dir/known_hosts', ['my dir/known_hosts']],
    ['two relative files', 'hosts_a hosts_b', ['hosts_a hosts_b']],
    ['a space before /', '/tmp/a /b/known_hosts', ['/tmp/a', '/b/known_hosts']],
    ['a space before a drive letter', '/tmp/disk C:/known_hosts', ['/tmp/disk', 'C:/known_hosts']],
    ['a space before ~/', '/tmp/my ~/known_hosts', ['/tmp/my', '~/known_hosts']],
    ['a space before ~', '/tmp/my ~dir/known_hosts', ['/tmp/my', '~dir/known_hosts']],
  ])('%s', (_label, value, paths) => {
    expect(splitKnownHostsFileList(value)).toEqual(paths);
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

  it.skipIf(process.platform === 'win32')(
    'executes ssh -G for the selected alias and throws stderr on failure',
    async () => {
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
    }
  );

  it.skipIf(process.platform === 'win32')(
    'times out ssh -G so Match exec cannot hang callers indefinitely',
    async () => {
      // Like a slow `Match exec` command: a child of ssh that outlives it and holds its pipes.
      // The lookup must fail at the timeout, not when that child finally exits.
      const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-g-timeout-'));
      const sshPath = join(dir, 'ssh');
      const marker = join(dir, 'match-exec-finished');
      await writeFile(sshPath, `#!/bin/sh\n/bin/sh -c 'sleep 3; touch "$0"' '${marker}'\n`);
      await chmod(sshPath, 0o755);

      await expect(resolveSshConfig('corp-dev', { sshPath, timeoutMs: 50 })).rejects.toThrow(
        'ssh -G timed out after 50ms'
      );
      expect(existsSync(marker)).toBe(false);
    }
  );

  it.skipIf(!hasSsh || process.platform === 'win32')(
    'fails at the timeout while a real Match exec command still runs',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-g-match-exec-'));
      const marker = join(dir, 'match-exec-finished');
      const configPath = join(dir, 'config');
      await writeFile(configPath, `Match exec "sleep 3; touch '${marker}'"\n  User someone\n`);
      const runner = createExecFileSshConfigRunner({
        extraArgs: ['-F', configPath],
        timeoutMs: 200,
      });

      await expect(resolveSshConfig('corp-dev', { runner })).rejects.toThrow(
        'ssh -G timed out after 200ms'
      );
      expect(existsSync(marker)).toBe(false);
    }
  );

  it.skipIf(process.platform === 'win32')('bounds ssh -G output with maxBuffer', async () => {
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
    expect(
      resolveAgentSocketFromResolved(await resolveSshConfig('corp-dev', { runner }), process.env)
    ).toEqual({
      kind: 'disabled',
    });
  });

  it('expands IdentityAgent environment variable values when resolving agent sockets', async () => {
    const cases = [
      {
        env: { WORK_AGENT: '/tmp/work-agent.sock' },
        setting: 'identityagent $WORK_AGENT',
        expected: { kind: 'socket', path: '/tmp/work-agent.sock' },
      },
      {
        env: { SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
        setting: 'identityagent SSH_AUTH_SOCK',
        expected: { kind: 'socket', path: '/tmp/default-agent.sock' },
      },
      { env: {}, setting: 'identityagent ${MISSING_AGENT}', expected: { kind: 'unset' } },
    ] as const;
    for (const { env, setting, expected } of cases) {
      const runner = async () => ({
        stdout: `hostname dev.internal\nuser alice\nport 22\n${setting}\n`,
        stderr: '',
      });
      expect(
        resolveAgentSocketFromResolved(await resolveSshConfig('corp-dev', { runner }), env)
      ).toEqual(expected);
    }
  });
});

describe('resolveWindowsSshExecutable', () => {
  it.each([
    [
      { SystemRoot: 'D:\\Windows' },
      'D:\\Windows\\System32\\OpenSSH\\ssh.exe',
    ],
    [
      { SYSTEMROOT: 'E:\\Windows' },
      'E:\\Windows\\System32\\OpenSSH\\ssh.exe',
    ],
    [{ SystemRoot: '/invalid' }, 'C:\\Windows\\System32\\OpenSSH\\ssh.exe'],
  ])('uses the Windows system root when OpenSSH exists', (env, expected) => {
    expect(
      resolveWindowsSshExecutable(env, (candidate) => candidate === expected)
    ).toBe(expected);
  });

  it('leaves a missing fallback as a plain ssh spawn failure', () => {
    expect(resolveWindowsSshExecutable({ SystemRoot: 'C:\\Windows' }, () => false)).toBe('ssh');
  });
});

describe('createExecFileSshConfigRunner', () => {
  function fakeChild(): ChildProcessModule.ChildProcess {
    const child = new EventEmitter() as ChildProcessModule.ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, {
      stdout,
      stderr,
      kill: vi.fn(),
    });
    return child;
  }

  it('honors an explicit sshPath on Windows', async () => {
    const child = fakeChild();
    vi.mocked(spawn).mockImplementationOnce(() => child);
    const promise = createExecFileSshConfigRunner({
      platform: 'win32',
      sshPath: 'C:\\Custom\\ssh.exe',
      env: { SystemRoot: 'C:\\Windows' },
    })('corp-dev');
    (child.stdout as PassThrough).end('hostname dev.internal\n');
    (child.stderr as PassThrough).end();
    child.emit('close', 0);

    await expect(promise).resolves.toMatchObject({ stdout: 'hostname dev.internal\n' });
    expect(vi.mocked(spawn)).toHaveBeenCalledWith(
      'C:\\Custom\\ssh.exe',
      ['-G', 'corp-dev'],
      expect.objectContaining({ cwd: 'C:\\Windows' })
    );
  });

  it('does not resolve a bare Windows ssh name from cwd', async () => {
    const child = fakeChild();
    vi.mocked(spawn).mockImplementationOnce(() => child);
    const promise = createExecFileSshConfigRunner({
      platform: 'win32',
      sshPath: 'ssh.exe',
      env: { SystemRoot: 'C:\\Windows', PATH: 'C:\\evil-repo' },
      fileExists: () => false,
    })('corp-dev');
    (child.stdout as PassThrough).end('hostname dev.internal\n');
    (child.stderr as PassThrough).end();
    child.emit('close', 0);

    await expect(promise).resolves.toMatchObject({ stdout: 'hostname dev.internal\n' });
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[0]).toBe('ssh');
  });

  it.skipIf(process.platform === 'win32')(
    'resolves config without a Windows console window',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-config-hidden-'));
      const sshPath = join(dir, 'ssh');
      await writeFile(sshPath, '#!/bin/sh\nprintf "hostname dev.internal\\n"\n');
      await chmod(sshPath, 0o755);
      vi.mocked(spawn).mockClear();

      await expect(createExecFileSshConfigRunner({ sshPath })('corp-dev')).resolves.toMatchObject({
        stdout: 'hostname dev.internal\n',
      });
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(
        sshPath,
        ['-G', 'corp-dev'],
        expect.objectContaining({ windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      );
    }
  );

  it.skipIf(process.platform === 'win32')(
    'gives ssh -G no stdin to wait on, as OpenSSH for Windows would',
    async () => {
      // OpenSSH for Windows never returns from ssh -G while its stdin is a pipe. Stand in for it
      // with a script that reads stdin to the end before answering.
      const dir = await mkdtemp(join(tmpdir(), 'emdash-ssh-config-stdin-'));
      const sshPath = join(dir, 'ssh');
      await writeFile(sshPath, '#!/bin/sh\ncat > /dev/null\nprintf "hostname dev.internal\\n"\n');
      await chmod(sshPath, 0o755);

      await expect(createExecFileSshConfigRunner({ sshPath })('corp-dev')).resolves.toMatchObject({
        stdout: 'hostname dev.internal\n',
      });
    }
  );
});
