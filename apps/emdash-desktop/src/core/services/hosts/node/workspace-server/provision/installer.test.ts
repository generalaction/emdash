import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatCommandLine } from '@emdash/core/primitives/exec/api';
import { protocolMajor, PROTOCOL_VERSION } from '@emdash/core/workspace-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceServerLayout } from '../layout';
import {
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
    const exec = vi
      .fn()
      .mockResolvedValue({ stdout: 'versions/0.1.0-dev.abc123\n', stderr: '', exitCode: 0 });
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
      { command: 'readlink', args: ['--', layout.currentLink] },
      expect.objectContaining({ timeoutMs: 10_000 })
    );
  });

  it('resolves the channel pointer before installing when no version is provided', async () => {
    const execScript = vi
      .fn()
      .mockResolvedValueOnce({ stdout: pointerBody('0.1.0'), stderr: '', exitCode: 0 })
      .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
    const exec = vi.fn().mockResolvedValue({
      stdout: 'versions/0.1.0\n',
      stderr: '',
      exitCode: 0,
    });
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
    const exec = vi.fn().mockResolvedValue({
      stdout: 'versions/1.2.2\n',
      stderr: '',
      exitCode: 0,
    });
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
    const exec = vi.fn(async () => ({
      stdout: '/tmp/versions/1.2.3\n',
      stderr: '',
      exitCode: 0,
    }));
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

  it.each([
    ['a protocol version', { stdout: manifestBody('12.2.0'), exitCode: 0 }, 12],
    ['no protocol version', { stdout: '{"version":"1.2.3"}', exitCode: 0 }, undefined],
    ['an invalid protocol version', { stdout: manifestBody('next'), exitCode: 0 }, undefined],
    ['a missing or non-regular manifest', { stdout: '', exitCode: 1 }, undefined],
    ['a malformed manifest', { stdout: '{', exitCode: 0 }, undefined],
    [
      'an oversized manifest',
      { stdout: `${manifestBody('13.0.0')}${' '.repeat(16 * 1_024)}`, exitCode: 0 },
      undefined,
    ],
  ])('reads the installed protocol from the manifest: %s', async (_name, reply, expected) => {
    const exec = vi.fn(async () => ({ ...reply, stderr: '' }));
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
    });

    await expect(
      installer.installedProtocolMajor('ssh-1', workspaceServerLayout('/home/devuser'), '1.2.3')
    ).resolves.toBe(expected);
    expect(exec).toHaveBeenCalledWith(
      {
        command: 'sh',
        args: [
          '-c',
          expect.stringContaining('test -f "$1"'),
          'sh',
          '/home/devuser/.emdash/workspace-server/versions/1.2.3/manifest.json',
        ],
      },
      expect.objectContaining({ timeoutMs: 5_000 })
    );
  });

  it.each(['SshExecTimeoutError', 'SshExecOutputOverflowError'])(
    'treats a manifest read that ends in %s as unreadable',
    async (name) => {
      const failure = Object.assign(new Error('bounded read failed'), { name });
      const installer = new WorkspaceServerInstaller({
        ssh: {
          ensureProxy: vi.fn(
            async () => ({ exec: vi.fn(async () => Promise.reject(failure)) }) as never
          ),
        },
      });

      await expect(
        installer.installedProtocolMajor('ssh-1', workspaceServerLayout('/home/devuser'), '1.2.3')
      ).resolves.toBeUndefined();
    }
  );

  it('lets a lost SSH connection during the manifest read fail the attempt', async () => {
    const installer = new WorkspaceServerInstaller({
      ssh: {
        ensureProxy: vi.fn(
          async () =>
            ({ exec: vi.fn(async () => Promise.reject(new Error('Not connected'))) }) as never
        ),
      },
    });

    await expect(
      installer.installedProtocolMajor('ssh-1', workspaceServerLayout('/home/devuser'), '1.2.3')
    ).rejects.toThrow('Not connected');
  });

  it.each(['a b', "1.2.3'", '1.2.3\nx', '$(touch pwned)', '-1.2.3', '1.2.3/../../etc'])(
    'never builds a manifest path from an unvalidated version name %j',
    async (version) => {
      const exec = vi.fn();
      const installer = new WorkspaceServerInstaller({
        ssh: { ensureProxy: vi.fn(async () => ({ exec }) as never) },
      });
      const layout = workspaceServerLayout('/home/devuser');

      await expect(installer.installedProtocolMajor('ssh-1', layout, version)).rejects.toThrow(
        'Invalid workspace-server version'
      );
      expect(exec).not.toHaveBeenCalled();
      // The installed name comes from the remote's `current` link and is validated the same way.
      const readlink = vi.fn(async () => ({
        stdout: `versions/${version}\n`,
        stderr: '',
        exitCode: 0,
      }));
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
      exec: (command: { command: string; args: string[] }, options: { timeoutMs?: number }) =>
        new Promise((resolve) => {
          execFile(
            '/bin/sh',
            ['-c', formatCommandLine(command, 'posix')],
            { timeout: options.timeoutMs, maxBuffer: 1024 * 1024 * 4 },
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

    async function layoutWith(manifest: 'json' | 'large' | 'fifo' | 'missing' | 'empty') {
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
      return layout;
    }

    it.each([
      ['json', protocolMajor()],
      ['large', undefined],
      ['fifo', undefined],
      ['missing', undefined],
      ['empty', undefined],
    ] as const)('reads a %s manifest within its bounds', async (manifest, expected) => {
      const layout = await layoutWith(manifest);
      const installer = new WorkspaceServerInstaller({
        ssh: { ensureProxy: vi.fn(async () => localProxy as never) },
      });

      const started = Date.now();
      await expect(installer.installedProtocolMajor('ssh-1', layout, '1.2.3')).resolves.toBe(
        expected
      );
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(existsSync(path.join(process.cwd(), 'pwned'))).toBe(false);
      expect(existsSync(path.join(root, 'pwned'))).toBe(false);
    });
  });
});

function manifestBody(protocolVersion: string): string {
  return `${JSON.stringify({ name: '@emdash/workspace-server', version: '1.2.3', protocolVersion })}\n`;
}

function pointerBody(artifactVersion: string, protocolVersion = PROTOCOL_VERSION): string {
  return `${JSON.stringify({ artifactVersion, protocolVersion })}\n`;
}
