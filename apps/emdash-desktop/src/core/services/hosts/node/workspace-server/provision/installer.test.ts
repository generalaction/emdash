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

const installBaseUrl = 'http://minio:9000/emdash-releases/workspace-server';

describe('workspace-server installer command', () => {
  it('downloads the immutable hosted script and pins the selected version', () => {
    const command = buildWorkspaceServerInstallCommand(
      "http://minio:9000/emdash artifact's/$(printf injected)",
      '1.2.3-canary.4'
    );

    expect(command).toContain(
      "curl -fsSL --output \"$install_script\" -- 'http://minio:9000/emdash%20artifact'\\''s/$(printf%20injected)/1.2.3-canary.4/install.sh'"
    );
    expect(command).toContain(
      "sh \"$install_script\" --base-url 'http://minio:9000/emdash%20artifact'\\''s/$(printf%20injected)' --version 1.2.3-canary.4"
    );
    expect(command).toContain('if ! curl');
    expect(command).toContain('exit 41');
  });

  it('rejects unsupported install base URL protocols', () => {
    expect(() =>
      buildWorkspaceServerInstallCommand('ftp://releases.example.test', '1.2.3')
    ).toThrow(expect.objectContaining({ code: 'artifact-download-failed' }));
    expect(() =>
      buildWorkspaceServerInstallCommand('file:///opt/emdash-artifacts', '1.2.3')
    ).toThrow(expect.objectContaining({ code: 'artifact-download-failed' }));
  });

  it('builds the stable channel pointer command for the desktop protocol major', () => {
    const command = buildWorkspaceServerChannelPointerCommand(
      'https://releases.example.test/workspace-server',
      'stable',
      protocolMajor()
    );

    expect(command).toContain(
      `curl -fsSL -- https://releases.example.test/workspace-server/channels/stable/protocol-${protocolMajor()}.json`
    );
    expect(command).not.toContain('/channels/canary/');
  });

  it('falls back from the canary pointer to the stable pointer in the remote script', () => {
    const command = buildWorkspaceServerChannelPointerCommand(
      'https://releases.example.test/workspace-server',
      'canary',
      protocolMajor()
    );

    expect(command).toContain(
      `curl -fsSL -- https://releases.example.test/workspace-server/channels/canary/protocol-${protocolMajor()}.json 2>/dev/null || curl -fsSL -- https://releases.example.test/workspace-server/channels/stable/protocol-${protocolMajor()}.json`
    );
    expect(command).toContain(
      `wget -qO- -- https://releases.example.test/workspace-server/channels/canary/protocol-${protocolMajor()}.json 2>/dev/null || wget -qO- -- https://releases.example.test/workspace-server/channels/stable/protocol-${protocolMajor()}.json`
    );
  });

  it('executes a pinned hosted installer through the SSH proxy', async () => {
    const execScript = vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const exec = vi.fn().mockResolvedValue(framed('versions/0.1.0-dev.abc123\n'));
    const ensureProxy = vi.fn(async () => ({ exec, execScript }) as never);
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy },
      baseUrl: installBaseUrl,
    });
    const layout = workspaceServerLayout('/home/devuser');

    await installer.install({
      connectionId: 'ssh-1',
      layout,
      version: '0.1.0-dev.abc123',
    });

    expect(ensureProxy).toHaveBeenCalledWith('ssh-1');
    expect(execScript).toHaveBeenCalledWith(
      expect.stringContaining(`${installBaseUrl}/0.1.0-dev.abc123/install.sh`),
      expect.objectContaining({ timeoutMs: 300_000 })
    );
    expect(execScript.mock.calls[0]?.[0]).toContain('--version 0.1.0-dev.abc123');
    expect(exec).toHaveBeenCalledWith(
      {
        command: 'sh',
        args: ['-c', expect.stringContaining('readlink -- "$1"'), 'sh', layout.currentLink],
      },
      expect.objectContaining({ timeoutMs: 10_000 })
    );
  });

  it('resolves the channel pointer before installing when no version is provided', async () => {
    const execScript = vi
      .fn()
      .mockResolvedValueOnce({ stdout: pointerBody('0.1.0'), stderr: '', exitCode: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
    const exec = vi.fn().mockResolvedValue(framed('versions/0.1.0\n'));
    const ensureProxy = vi.fn(async () => ({ exec, execScript }) as never);
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy },
      baseUrl: installBaseUrl,
    });

    await installer.install({
      connectionId: 'ssh-1',
      layout: workspaceServerLayout('/home/devuser'),
    });

    expect(execScript).toHaveBeenCalledTimes(2);
    expect(execScript.mock.calls[0]?.[0]).toContain(
      `${installBaseUrl}/channels/stable/protocol-${protocolMajor()}.json`
    );
    expect(execScript.mock.calls[1]?.[0]).toContain(`${installBaseUrl}/0.1.0/install.sh`);
    expect(execScript.mock.calls[1]?.[0]).toContain('--version 0.1.0');
  });

  it('parses the available version from the channel pointer', async () => {
    const execScript = vi.fn().mockResolvedValue({
      stdout: pointerBody('0.1.0-dev.abc123'),
      stderr: '',
      exitCode: 0,
    });
    const ensureProxy = vi.fn(async () => ({ execScript }) as never);
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy },
      baseUrl: installBaseUrl,
    });

    await expect(installer.availableVersion('ssh-1')).resolves.toBe('0.1.0-dev.abc123');

    expect(ensureProxy).toHaveBeenCalledWith('ssh-1');
    expect(execScript).toHaveBeenCalledWith(
      expect.stringContaining(
        `curl -fsSL -- ${installBaseUrl}/channels/stable/protocol-${protocolMajor()}.json`
      ),
      expect.objectContaining({ timeoutMs: 10_000 })
    );
  });

  it('rejects an invalid channel pointer body', async () => {
    const execScript = vi.fn().mockResolvedValue({
      stdout: 'not JSON\n',
      stderr: '',
      exitCode: 0,
    });
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ execScript }) as never) },
    });

    await expect(installer.availableVersion('ssh-1')).rejects.toMatchObject({
      code: 'artifact-download-failed',
      message: expect.stringContaining('channel pointer is invalid'),
    });
  });

  it('rejects a channel pointer for a different protocol major', async () => {
    const wrongMajor = protocolMajor() + 1;
    const execScript = vi.fn().mockResolvedValue({
      stdout: pointerBody('0.2.0', `${wrongMajor}.0.0`),
      stderr: '',
      exitCode: 0,
    });
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ execScript }) as never) },
    });

    await expect(installer.availableVersion('ssh-1')).rejects.toMatchObject({
      code: 'artifact-download-failed',
      message: expect.stringContaining(
        `expected protocol major ${protocolMajor()}, received ${wrongMajor}`
      ),
    });
  });

  it('rejects an install that does not select the requested version', async () => {
    const execScript = vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const exec = vi.fn().mockResolvedValue(framed('versions/1.2.2\n'));
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec, execScript }) as never) },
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
    const execScript = vi.fn().mockResolvedValue({ stdout: '', stderr: 'failed', exitCode });
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ execScript }) as never) },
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
