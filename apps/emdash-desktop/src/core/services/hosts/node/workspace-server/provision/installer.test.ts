import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatCommandLine } from '@emdash/core/primitives/exec/api';
import { protocolMajor, PROTOCOL_VERSION } from '@emdash/core/workspace-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceServerLayout } from '../layout';
import {
  CONTROL_READ_FRAME,
  buildWorkspaceServerChannelPointerCommand,
  buildWorkspaceServerInstallCommand,
  WorkspaceServerInstaller,
} from './installer';
import { createNoisyShellRemote } from './testing/noisy-shell-remote';

const installBaseUrl = 'http://minio:9000/emdash-releases/workspace-server';

describe('workspace-server installer command', () => {
  it('passes the install script URL, base URL and version as arguments, never in the script', () => {
    const baseUrl = "http://minio:9000/emdash artifact's/$(printf injected)`x`;y";
    const command = buildWorkspaceServerInstallCommand(baseUrl, '1.2.3-canary.4');
    const normalized = "http://minio:9000/emdash%20artifact's/$(printf%20injected)%60x%60;y";

    expect(command).toEqual({
      command: 'sh',
      args: [
        '-c',
        expect.stringContaining('sh "$f" --base-url "$2" --version "$3"'),
        'sh',
        `${normalized}/1.2.3-canary.4/install.sh`,
        normalized,
        '1.2.3-canary.4',
      ],
    });
    expect(command.args[1]).not.toContain('minio');
    // One line, no `!`: csh and tcsh login shells run it, and it runs install.sh under `sh`.
    expect(formatCommandLine(command, 'posix')).not.toMatch(/[\n\r!]/);
  });

  it.skipIf(process.platform === 'win32')('install script falls back to wget', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-installer-wget-'));
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    await writeFile(
      path.join(bin, 'wget'),
      '#!/bin/sh\n' +
        'output=\n' +
        'while [ "$#" -gt 0 ]; do\n' +
        '  if [ "$1" = "-qO" ]; then shift; output=$1; fi\n' +
        '  shift\n' +
        'done\n' +
        'printf \'printf "wget-ran:%%s" "$4" > "$TMPDIR/wget-ran"\\n\' > "$output"\n',
      { mode: 0o755 }
    );
    await writeFile(path.join(bin, 'rm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(path.join(bin, 'sh'), '#!/bin/sh\nexec /bin/sh "$@"\n', { mode: 0o755 });

    const command = buildWorkspaceServerInstallCommand(installBaseUrl, '1.2.3');
    execFileSync('/bin/sh', command.args, {
      env: { PATH: bin, TMPDIR: root },
      stdio: 'pipe',
    });

    await expect(
      import('node:fs/promises').then(({ readFile }) =>
        readFile(path.join(root, 'wget-ran'), 'utf8')
      )
    ).resolves.toBe('wget-ran:1.2.3');
  });

  it.skipIf(process.platform === 'win32')('maps curl download failures to exit 41', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-installer-curl-failure-'));
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'curl'), '#!/bin/sh\nexit 22\n', { mode: 0o755 });
    await writeFile(path.join(bin, 'rm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const command = buildWorkspaceServerInstallCommand(installBaseUrl, '1.2.3');
    expect(() =>
      execFileSync('/bin/sh', command.args, {
        env: { PATH: bin, TMPDIR: root },
        stdio: 'pipe',
      })
    ).toThrow(expect.objectContaining({ status: 41 }));
  });

  it.skipIf(process.platform === 'win32')('maps wget download failures to exit 41', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'emdash-installer-wget-failure-'));
    const bin = path.join(root, 'bin');
    await mkdir(bin);
    await writeFile(path.join(bin, 'wget'), '#!/bin/sh\nexit 8\n', { mode: 0o755 });
    await writeFile(path.join(bin, 'rm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const command = buildWorkspaceServerInstallCommand(installBaseUrl, '1.2.3');
    expect(() =>
      execFileSync('/bin/sh', command.args, {
        env: { PATH: bin, TMPDIR: root },
        stdio: 'pipe',
      })
    ).toThrow(expect.objectContaining({ status: 41 }));
  });

  it('rejects unsupported install base URL protocols', () => {
    expect(() =>
      buildWorkspaceServerInstallCommand('ftp://releases.example.test', '1.2.3')
    ).toThrow(expect.objectContaining({ code: 'artifact-download-failed' }));
    expect(() =>
      buildWorkspaceServerInstallCommand('file:///opt/emdash-artifacts', '1.2.3')
    ).toThrow(expect.objectContaining({ code: 'artifact-download-failed' }));
  });

  it.each([
    ['stable', ''],
    [
      'canary',
      `https://releases.example.test/workspace-server/channels/stable/protocol-${protocolMajor()}.json`,
    ],
  ] as const)(
    'passes the %s channel pointer URL and its fallback as arguments',
    (channel, fallback) => {
      const read = buildWorkspaceServerChannelPointerCommand(
        'https://releases.example.test/workspace-server',
        channel,
        protocolMajor()
      );

      expect(read.args).toEqual([
        `https://releases.example.test/workspace-server/channels/${channel}/protocol-${protocolMajor()}.json`,
        fallback,
      ]);
      expect(read.script).not.toContain('releases.example.test');
      expect(read.script).not.toMatch(/[\n\r!']/);
    }
  );

  it('executes a pinned hosted installer through the SSH proxy', async () => {
    const exec = vi.fn(async (command: { args: string[] }) =>
      command.args[1]?.includes('trap cleanup')
        ? { stdout: '', stderr: '', exitCode: 0 }
        : framed('versions/0.1.0-dev.abc123\n')
    );
    const ensureProxy = vi.fn(async () => ({ exec }) as never);
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy },
      baseUrl: installBaseUrl,
    });
    const layout = workspaceServerLayout('/home/devuser');

    const installed = await installer.install({
      connectionId: 'ssh-1',
      layout,
      version: '0.1.0-dev.abc123',
    });

    expect(installed).toBe('0.1.0-dev.abc123');
    expect(ensureProxy).toHaveBeenCalledWith('ssh-1');
    expect(exec).toHaveBeenCalledWith(
      buildWorkspaceServerInstallCommand(installBaseUrl, '0.1.0-dev.abc123'),
      expect.objectContaining({ timeoutMs: 300_000 })
    );
    expect(exec).toHaveBeenCalledWith(
      {
        command: 'sh',
        args: ['-c', expect.stringContaining('readlink -- "$1"'), 'sh', layout.currentLink],
      },
      expect.objectContaining({ timeoutMs: 10_000 })
    );
  });

  it('resolves the channel pointer before installing when no version is provided', async () => {
    const exec = vi.fn(async (command: { args: string[] }) => {
      if (command.args[1]?.includes('command -v curl')) return framed(pointerBody('0.1.0'));
      if (command.args[1]?.includes('trap cleanup')) return { stdout: '', stderr: '', exitCode: 0 };
      return framed('versions/0.1.0\n');
    });
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
      baseUrl: installBaseUrl,
    });

    await installer.install({
      connectionId: 'ssh-1',
      layout: workspaceServerLayout('/home/devuser'),
    });

    expect(exec.mock.calls[0]?.[0].args).toContain(
      `${installBaseUrl}/channels/stable/protocol-${protocolMajor()}.json`
    );
    expect(exec.mock.calls[1]?.[0]).toEqual(
      buildWorkspaceServerInstallCommand(installBaseUrl, '0.1.0')
    );
  });

  it('parses the available version from the channel pointer, ignoring shell output around it', async () => {
    const exec = vi.fn(async () => framed(pointerBody('0.1.0-dev.abc123')));
    const ensureProxy = vi.fn(async () => ({ exec }) as never);
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy },
      baseUrl: installBaseUrl,
    });

    await expect(installer.availableVersion('ssh-1')).resolves.toBe('0.1.0-dev.abc123');

    expect(ensureProxy).toHaveBeenCalledWith('ssh-1');
    expect(exec).toHaveBeenCalledWith(
      {
        command: 'sh',
        args: [
          '-c',
          expect.stringContaining('command -v curl'),
          'sh',
          `${installBaseUrl}/channels/stable/protocol-${protocolMajor()}.json`,
          '',
        ],
      },
      expect.objectContaining({ timeoutMs: 10_000 })
    );
  });

  it.each([
    ['a failed download', () => framed('', '22'), 'Could not resolve'],
    ['no curl or wget', () => framed('', '41'), 'Could not resolve'],
    [
      'no complete frame',
      () => ({ stdout: 'banner\n', stderr: '', exitCode: 1 }),
      'Could not read',
    ],
  ])('rejects the channel pointer read on %s', async (_name, reply, message) => {
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec: vi.fn(async () => reply()) }) as never) },
    });

    await expect(installer.availableVersion('ssh-1')).rejects.toThrow(message);
  });

  it('rejects an invalid channel pointer body', async () => {
    const installer = new WorkspaceServerInstaller({
      ssh: {
        ensureProxy: vi.fn(
          async () => ({ exec: vi.fn(async () => framed('not JSON\n')) }) as never
        ),
      },
    });

    await expect(installer.availableVersion('ssh-1')).rejects.toMatchObject({
      code: 'artifact-download-failed',
      message: expect.stringContaining('channel pointer is invalid'),
    });
  });

  it('rejects a channel pointer for a different protocol major', async () => {
    const wrongMajor = protocolMajor() + 1;
    const exec = vi.fn(async () => framed(pointerBody('0.2.0', `${wrongMajor}.0.0`)));
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
    });

    await expect(installer.availableVersion('ssh-1')).rejects.toMatchObject({
      code: 'artifact-download-failed',
      message: expect.stringContaining(
        `expected protocol major ${protocolMajor()}, received ${wrongMajor}`
      ),
    });
  });

  it('rejects an install that does not select the requested version', async () => {
    const exec = vi.fn(async (command: { args: string[] }) =>
      command.args[1]?.includes('trap cleanup')
        ? { stdout: '', stderr: '', exitCode: 0 }
        : framed('versions/1.2.2\n')
    );
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
      baseUrl: installBaseUrl,
    });

    await expect(
      installer.install({
        connectionId: 'ssh-1',
        layout: workspaceServerLayout('/home/devuser'),
        version: '1.2.3',
      })
    ).rejects.toMatchObject({
      code: 'install-failed',
      message: expect.stringContaining('installed 1.2.2 instead of 1.2.3'),
    });
  });

  it.each([
    [40, 'unsupported-platform'],
    [41, 'artifact-download-failed'],
    [42, 'install-failed'],
  ] as const)('maps installer exit %i to %s', async (exitCode, code) => {
    const exec = vi.fn().mockResolvedValue({ stdout: 'banner\n', stderr: 'failed', exitCode });
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
      baseUrl: 'https://releases.example.test/workspace-server',
    });

    await expect(
      installer.install({
        connectionId: 'ssh-1',
        layout: workspaceServerLayout('/home/devuser'),
        version: '1.2.3',
      })
    ).rejects.toMatchObject({ code });
  });

  it('rejects a current link that points outside the managed versions directory', async () => {
    const exec = vi.fn(async () => framed('/tmp/versions/1.2.3\n'));
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
    });

    await expect(
      installer.installedVersion('ssh-1', workspaceServerLayout('/home/devuser'))
    ).rejects.toMatchObject({
      code: 'install-failed',
      message: expect.stringContaining('points outside versions/'),
    });
  });

  const reply = (stdout: string, exitCode = 0, stderr = '') => ({ stdout, stderr, exitCode });
  const readWith = (exec: ReturnType<typeof vi.fn>) =>
    new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
    }).installedManifest('ssh-1', workspaceServerLayout('/home/devuser'), '1.2.3');

  it.each([
    ['a protocol version', framed(manifestBody('12.2.0')), { protocolMajor: 12 }],
    [
      'a missing file',
      framed('', 'missing'),
      { damaged: expect.stringContaining('no manifest.json') },
    ],
    [
      'a non-regular file',
      framed('', 'not-regular'),
      { damaged: expect.stringContaining('not a regular file') },
    ],
    [
      'an oversized file',
      framed(`${manifestBody('13.0.0')}${' '.repeat(16 * 1_024)}`),
      { damaged: expect.stringContaining('larger than 16 KiB') },
    ],
    [
      'no protocol version',
      framed('{"version":"1.2.3"}'),
      { damaged: expect.stringContaining('not a valid manifest') },
    ],
    [
      'an invalid protocol version',
      framed(manifestBody('next')),
      { damaged: expect.stringContaining('not a valid manifest') },
    ],
    ['malformed JSON', framed('{'), { damaged: expect.stringContaining('not a valid manifest') }],
  ])('reads the manifest: %s', async (_name, result, expected) => {
    const exec = vi.fn(async () => result);

    await expect(readWith(exec)).resolves.toEqual(expected);
    expect(exec).toHaveBeenCalledWith(
      {
        command: 'sh',
        args: [
          '-c',
          expect.stringContaining('if [ -f "$1" ]'),
          'sh',
          '/home/devuser/.emdash/workspace-server/versions/1.2.3/manifest.json',
        ],
      },
      expect.objectContaining({ timeoutMs: 5_000 })
    );
  });

  it.each([
    ['a missing sh or head', () => reply('', 127, 'sh: head: not found')],
    ['an I/O error from head', () => reply('', 1, 'head: error reading: Input/output error')],
    ['no frame at all', () => reply('emdash-manifest:missing\n', 3)],
    ['a frame that never ends', () => reply(`${CONTROL_READ_FRAME} begin\n{"protocolVersion"`, 1)],
    ['a status from head', () => framed('partial', '1')],
    [
      'a timeout',
      () => Promise.reject(Object.assign(new Error('timed out'), { name: 'SshExecTimeoutError' })),
    ],
    [
      'an output overflow',
      () =>
        Promise.reject(
          Object.assign(new Error('too much'), { name: 'SshExecOutputOverflowError' })
        ),
    ],
    ['a lost connection', () => Promise.reject(new Error('Not connected'))],
  ])('fails the attempt instead of reporting damage on %s', async (_name, outcome) => {
    await expect(readWith(vi.fn(async () => outcome()))).rejects.toThrow();
  });

  it.each(['current', 'manifest'] as const)(
    'sends the %s read as one line that csh and tcsh accept',
    async (read) => {
      const exec = vi.fn(async (_command: { command: string; args: string[] }) =>
        framed(read === 'current' ? 'versions/1.2.3\n' : manifestBody('13.0.0'))
      );
      const installer = new WorkspaceServerInstaller({
        ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
      });
      const layout = workspaceServerLayout('/home/devuser');

      if (read === 'current') await installer.installedVersion('ssh-1', layout);
      else await installer.installedManifest('ssh-1', layout, '1.2.3');

      const [command] = exec.mock.calls[0]!;
      const line = formatCommandLine(command, 'posix');
      // csh and tcsh reject a newline inside a quoted argument and expand `!` even within quotes.
      expect(line).not.toMatch(/[\n\r!]/);
      expect(command.args[1]).toContain(CONTROL_READ_FRAME);
    }
  );

  it.each([
    ['sh', () => reply('', 127, 'bash: line 1: sh: command not found')],
    ['head', () => framed('', '127')],
  ])('names a missing %s', async (command, outcome) => {
    await expect(readWith(vi.fn(async () => outcome()))).rejects.toMatchObject({
      name: 'RemoteCommandMissingError',
      command,
    });
  });

  it.each(['a b', "1.2.3'", '1.2.3\nx', '$(touch pwned)', '-1.2.3', '1.2.3/../../etc'])(
    'never builds a manifest path from an unvalidated version name %j',
    async (version) => {
      const exec = vi.fn();
      const installer = new WorkspaceServerInstaller({
        ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
      });
      const layout = workspaceServerLayout('/home/devuser');

      await expect(installer.installedManifest('ssh-1', layout, version)).rejects.toThrow(
        'Invalid workspace-server version'
      );
      expect(exec).not.toHaveBeenCalled();
      // The installed name comes from the remote's `current` link and is validated the same way.
      const readlink = vi.fn(async () => framed(`versions/${version}\n`));
      const fromRemote = new WorkspaceServerInstaller({
        ssh: { ensureProxy: vi.fn(async () => ({ exec: readlink }) as never) },
      });
      await expect(fromRemote.installedVersion('ssh-1', layout)).rejects.toMatchObject({
        code: 'install-failed',
      });
    }
  );

  describe.skipIf(process.platform === 'win32')('through a real POSIX shell', () => {
    // A base URL that needs quoting; `new URL` encodes the space and backticks, the rest survive.
    const hostileBaseUrl = `https://releases.test/a b'c"d$(touch pwned)\`touch pwned2\`;e`;
    const normalizedBase = new URL(hostileBaseUrl).href.replace(/\/$/, '');

    it.each([
      ['no output around it', '', ''],
      ['a banner before and output after it', 'welcome-banner', '\nbye\n'],
    ])(
      'reads the channel pointer and installs with %s, passing every value as an argument',
      async (_name, before, after) => {
        const home = path.join(root, 'home');
        await mkdir(home, { recursive: true });
        const remote = await createNoisyShellRemote({
          dir: root,
          home,
          before,
          after,
          pointerVersion: '1.2.3',
          protocolVersion: PROTOCOL_VERSION,
        });
        const installer = new WorkspaceServerInstaller({
          ssh: { ensureProxy: vi.fn(async () => remote.proxy as never) },
          baseUrl: hostileBaseUrl,
        });

        await installer.install({ connectionId: 'ssh-1', layout: workspaceServerLayout(home) });

        expect(await remote.requests()).toEqual([
          `${normalizedBase}/channels/stable/protocol-${protocolMajor()}.json`,
          `${normalizedBase}/1.2.3/install.sh`,
        ]);
        expect(await remote.installArgs()).toEqual([
          '--base-url',
          normalizedBase,
          '--version',
          '1.2.3',
        ]);
        for (const line of remote.lines) expect(line).not.toMatch(/[\n\r!]/);
        expect(existsSync(path.join(process.cwd(), 'pwned'))).toBe(false);
        expect(existsSync(path.join(root, 'pwned'))).toBe(false);
      }
    );

    // The remote runs the formatted command line in its login shell; this runs it in `sh`.
    let root: string;
    const localProxy = {
      exec: (
        command: { command: string; args: string[] },
        options: { timeoutMs?: number },
        env?: NodeJS.ProcessEnv
      ) =>
        new Promise((resolve) => {
          execFile(
            '/bin/sh',
            ['-c', formatCommandLine(command, 'posix')],
            { timeout: options.timeoutMs, maxBuffer: 1024 * 1024 * 4, env },
            (error, stdout, stderr) =>
              resolve({
                stdout,
                stderr,
                exitCode: error ? (typeof error.code === 'number' ? error.code : 124) : 0,
              })
          );
        }),
    };
    beforeEach(async () => {
      root = await mkdtemp(path.join(tmpdir(), 'emdash-manifest-'));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    async function layoutWith(
      manifest: 'json' | 'large' | 'fifo' | 'dangling' | 'missing' | 'empty'
    ) {
      // A home that needs quoting: space, both quotes, command substitutions and a backtick.
      const home = path.join(root, `h o'm"e$(touch pwned)\`touch pwned2\``);
      const layout = workspaceServerLayout(home);
      const directory = layout.versionDirectory('1.2.3');
      await mkdir(directory, { recursive: true });
      const file = path.join(directory, 'manifest.json');
      if (manifest === 'json') await writeFile(file, manifestBody(PROTOCOL_VERSION));
      if (manifest === 'large') await writeFile(file, Buffer.alloc(1024 * 1024, 0x7b));
      if (manifest === 'empty') await writeFile(file, '');
      if (manifest === 'fifo') execFileSync('mkfifo', [file]);
      if (manifest === 'dangling') await symlink(path.join(directory, 'gone'), file);
      return layout;
    }

    it.each([
      ['json', { protocolMajor: protocolMajor() }],
      ['large', { damaged: expect.stringContaining('larger than 16 KiB') }],
      ['fifo', { damaged: expect.stringContaining('not a regular file') }],
      ['dangling', { damaged: expect.stringContaining('not a regular file') }],
      ['missing', { damaged: expect.stringContaining('no manifest.json') }],
      ['empty', { damaged: expect.stringContaining('not a valid manifest') }],
    ] as const)('reads a %s manifest within its bounds', async (manifest, expected) => {
      const layout = await layoutWith(manifest);
      const installer = new WorkspaceServerInstaller({
        ssh: { ensureProxy: vi.fn(async () => localProxy as never) },
      });

      const started = Date.now();
      await expect(installer.installedManifest('ssh-1', layout, '1.2.3')).resolves.toEqual(
        expected
      );
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(existsSync(path.join(process.cwd(), 'pwned'))).toBe(false);
      expect(existsSync(path.join(root, 'pwned'))).toBe(false);
    });

    it.each(['sh', 'head'])('names %s when the remote PATH lacks it', async (missing) => {
      const layout = await layoutWith('json');
      // A PATH with nothing on it, or with only `sh`.
      const bin = path.join(root, `bin-${missing}`);
      await mkdir(bin, { recursive: true });
      if (missing === 'head') await symlink('/bin/sh', path.join(bin, 'sh'));
      const restricted = {
        exec: (command: { command: string; args: string[] }, options: { timeoutMs?: number }) =>
          localProxy.exec(command, options, { PATH: bin }),
      };
      const installer = new WorkspaceServerInstaller({
        ssh: { ensureProxy: vi.fn(async () => restricted as never) },
      });

      await expect(installer.installedManifest('ssh-1', layout, '1.2.3')).rejects.toMatchObject({
        name: 'RemoteCommandMissingError',
        command: missing,
      });
    });
  });
});

/** What a framed control-plane read prints. */
function framed(output: string, status = '0') {
  return {
    stdout: `${CONTROL_READ_FRAME} begin\n${output}\n${CONTROL_READ_FRAME} end ${status}\n`,
    stderr: '',
    exitCode: 0,
  };
}

function manifestBody(protocolVersion: string): string {
  return `${JSON.stringify({ name: '@emdash/workspace-server', version: '1.2.3', protocolVersion })}\n`;
}

function pointerBody(artifactVersion: string, protocolVersion = PROTOCOL_VERSION): string {
  return `${JSON.stringify({ artifactVersion, protocolVersion })}\n`;
}
