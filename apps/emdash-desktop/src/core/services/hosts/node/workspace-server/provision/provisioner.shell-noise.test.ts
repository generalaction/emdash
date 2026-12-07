import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION, type WireInitializeResult } from '@emdash/core/workspace-server';
import { createScope } from '@emdash/shared/concurrency';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HostStateModel } from '../../state-model';
import { workspaceServerLayout } from '../layout';
import { RemoteHostProbe } from './host-probe';
import { CONTROL_READ_FRAME, WorkspaceServerInstaller } from './installer';
import { WorkspaceServerProvisioner } from './provisioner';
import { createNoisyShellRemote } from './testing/noisy-shell-remote';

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
        const remote = { starts: 0 };
        const shell = await createNoisyShellRemote({
          dir: root,
          home,
          before,
          after,
          protocolVersion: PROTOCOL_VERSION,
        });
        const ssh = { ensureProxy: async () => shell.proxy as never };
        const scope = createScope({ label: 'shell-noise' });
        const model = new HostStateModel();
        const provisioner = new WorkspaceServerProvisioner({
          connectionId: 'ssh-1',
          scope,
          // The real platform and home probe, channel pointer and installer, all through the shell.
          host: new RemoteHostProbe('ssh-1', ssh),
          installer: new WorkspaceServerInstaller({ ssh, baseUrl: 'https://releases.test/ws' }),
          daemon: { start: async () => void (remote.starts += 1) } as never,
          model,
          wire: {
            dialOnce: vi
              .fn()
              .mockRejectedValueOnce(new Error('open failed: connect failed'))
              .mockResolvedValue(handshake(outcome === 'start' ? version : '1.2.3')),
          },
        });

        const result = await provisioner.ensure().then(
          () => undefined,
          (error: unknown) => error
        );

        const installs = await shell.installArgs();
        // Every command line is one line without `!`, so csh, tcsh and fish login shells run it,
        // and every read whose output is parsed is framed; install is judged by its exit status.
        for (const line of shell.lines) {
          expect(line).not.toMatch(/[\n\r!]/);
          if (!line.includes('trap cleanup')) expect(line).toContain(CONTROL_READ_FRAME);
        }
        if (outcome === 'start') {
          expect(result).toBeUndefined();
          expect(installs).toEqual([]);
          expect(remote.starts).toBe(1);
        } else if (outcome === 'install and start') {
          expect(result).toBeUndefined();
          expect(installs).toEqual([
            '--base-url',
            'https://releases.test/ws',
            '--version',
            '1.2.3',
          ]);
          expect(remote.starts).toBe(1);
        } else {
          expect(result).toMatchObject({
            manualRecovery: true,
            message: expect.stringContaining('not replaced'),
          });
          expect(installs).toEqual([]);
          expect(remote.starts).toBe(0);
        }
        model.dispose();
        await scope.dispose();
      }
    );
  }
);

function handshake(appVersion: string): WireInitializeResult {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agreedVersion: PROTOCOL_VERSION,
    agreedMinor: 0,
    server: { appVersion, daemonId: 'daemon', startedAt: 1 },
  };
}
