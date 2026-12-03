import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatCommandLine } from '@emdash/core/primitives/exec/api';
import { PROTOCOL_VERSION, type WireInitializeResult } from '@emdash/core/workspace-server';
import { createScope } from '@emdash/shared/concurrency';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HostStateModel } from '../../state-model';
import { workspaceServerLayout } from '../layout';
import { WorkspaceServerInstaller } from './installer';
import { WorkspaceServerProvisioner } from './provisioner';

/**
 * A remote login shell may print before and after every command (a banner or an `echo` in a
 * startup file). The control-plane reads run here through a real `/bin/sh`, wrapped in that noise;
 * the outcome must be the one the same installation gives without it (#3582 review).
 */
describe.skipIf(process.platform === 'win32')(
  'stopped-server provisioning with shell startup output',
  () => {
    const noises = {
      none: ['', ''],
      'a leading banner': ['welcome-banner\n', ''],
      'a leading banner without a newline': ['welcome-banner', ''],
      'trailing output': ['', '\nbye from .bash_logout\n'],
      'the old bare markers around it': [
        'emdash-manifest:missing\n',
        'emdash-manifest:not-regular\n',
      ],
    } as const;
    const manifests = [
      'valid',
      'missing',
      'not a regular file',
      'oversized',
      'unparsable',
    ] as const;
    const versions = { older: '1.0.0', same: '1.2.3', newer: '9.9.9' } as const;
    type Expected = 'start' | 'install and start' | 'damaged, kept';
    const expected = (
      manifest: (typeof manifests)[number],
      installed: keyof typeof versions
    ): Expected =>
      manifest === 'valid'
        ? 'start'
        : installed === 'newer'
          ? 'damaged, kept'
          : 'install and start';
    const cases = (Object.keys(noises) as (keyof typeof noises)[]).flatMap((noise) =>
      manifests.flatMap((manifest) =>
        (Object.keys(versions) as (keyof typeof versions)[]).map(
          (installed) => [manifest, installed, noise, expected(manifest, installed)] as const
        )
      )
    );
    let root: string;
    beforeAll(async () => {
      root = await mkdtemp(path.join(tmpdir(), 'emdash-shell-noise-'));
    });
    afterAll(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it.each(cases)(
      'manifest %s, installed %s, with %s → %s',
      async (manifest, installed, noise, outcome) => {
        const home = await mkdtemp(path.join(root, 'home-'));
        const layout = workspaceServerLayout(home);
        const version = versions[installed];
        await mkdir(layout.versionDirectory(version), { recursive: true });
        await symlink(`versions/${version}`, layout.currentLink);
        const file = path.join(layout.versionDirectory(version), 'manifest.json');
        if (manifest === 'valid')
          await writeFile(file, JSON.stringify({ protocolVersion: PROTOCOL_VERSION }));
        if (manifest === 'not a regular file') execFileSync('mkfifo', [file]);
        if (manifest === 'oversized') await writeFile(file, Buffer.alloc(1024 * 1024, 0x7b));
        if (manifest === 'unparsable') await writeFile(file, '{');
        const [before, after] = noises[noise];
        const remote = { installs: [] as string[], starts: 0 };
        const proxy = {
          // The login shell prints `before`, runs the command line, prints `after`, keeps its status.
          exec: (command: { command: string; args: string[] }, options: { timeoutMs?: number }) =>
            new Promise((resolve) => {
              const line = formatCommandLine(command, 'posix');
              execFile(
                '/bin/sh',
                [
                  '-c',
                  `printf '%s' "$NOISE_BEFORE"; ${line}; s=$?; printf '%s' "$NOISE_AFTER"; exit $s`,
                ],
                {
                  timeout: options.timeoutMs,
                  env: { ...process.env, NOISE_BEFORE: before, NOISE_AFTER: after },
                  maxBuffer: 4 * 1024 * 1024,
                },
                (error, stdout, stderr) =>
                  resolve({
                    stdout,
                    stderr,
                    exitCode: error ? (typeof error.code === 'number' ? error.code : 124) : 0,
                  })
              );
            }),
          // The channel pointer and the installer are not under test here: they answer cleanly.
          execScript: vi.fn(async (script: string) => {
            if (script.includes('protocol-'))
              return {
                stdout: JSON.stringify({
                  artifactVersion: '1.2.3',
                  protocolVersion: PROTOCOL_VERSION,
                }),
                stderr: '',
                exitCode: 0,
              };
            remote.installs.push(script);
            await mkdir(layout.versionDirectory('1.2.3'), { recursive: true });
            execFileSync('ln', ['-sfn', 'versions/1.2.3', layout.currentLink]);
            return { stdout: '', stderr: '', exitCode: 0 };
          }),
        };
        const scope = createScope({ label: 'shell-noise' });
        const model = new HostStateModel();
        const provisioner = new WorkspaceServerProvisioner({
          connectionId: 'ssh-1',
          scope,
          host: { probe: async () => ({ platform: 'posix', home }) } as never,
          installer: new WorkspaceServerInstaller({
            ssh: { ensureProxy: async () => proxy as never },
          }),
          daemon: { start: async () => void (remote.starts += 1) } as never,
          model,
          wire: {
            dialOnce: vi
              .fn()
              .mockRejectedValueOnce(new Error('open failed: connect failed'))
              .mockResolvedValue(handshake()),
          },
        });

        const result = await provisioner.ensure().then(
          () => undefined,
          (error: unknown) => error
        );

        if (outcome === 'start') {
          expect(result).toBeUndefined();
          expect(remote.installs).toEqual([]);
          expect(remote.starts).toBe(1);
        } else if (outcome === 'install and start') {
          expect(result).toBeUndefined();
          expect(remote.installs).toHaveLength(1);
          expect(remote.starts).toBe(1);
        } else {
          expect(result).toMatchObject({
            manualRecovery: true,
            message: expect.stringContaining('not replaced'),
          });
          expect(remote.installs).toEqual([]);
          expect(remote.starts).toBe(0);
        }
        model.dispose();
        await scope.dispose();
      }
    );
  }
);

function handshake(): WireInitializeResult {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agreedVersion: PROTOCOL_VERSION,
    agreedMinor: 0,
    server: { appVersion: '1.2.3', daemonId: 'daemon', startedAt: 1 },
  };
}
