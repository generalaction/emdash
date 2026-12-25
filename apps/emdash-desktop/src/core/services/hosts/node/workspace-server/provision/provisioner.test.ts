import { hostRef } from '@emdash/core/primitives/host/api';
import { PROTOCOL_VERSION, type WireInitializeResult } from '@emdash/core/workspace-server';
import { createScope } from '@emdash/shared/concurrency';
import { TimeoutError } from '@emdash/shared/scheduling';
import { createManualClock, deferred, type ManualClock } from '@emdash/shared/testing';
import { snapshot } from '@emdash/wire/state';
import { describe, expect, it, vi } from 'vitest';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import { translateHostPreparationError } from '../../runtime-resolution';
import { HostStateModel } from '../../state-model';
import { WorkspaceServerProtocolError } from '../connect/protocol';
import { WorkspaceServerDaemonError, WorkspaceServerStartPendingError } from './daemon-control';
import {
  CONTROL_READ_FRAME,
  WorkspaceServerInstallError,
  WorkspaceServerInstaller,
} from './installer';
import {
  AUTOMATIC_START_LIMIT,
  AUTOMATIC_START_WINDOW_MS,
  WorkspaceServerProvisioner,
} from './provisioner';

describe('WorkspaceServerProvisioner', () => {
  it('coalesces compatible fast-path ensures without installing or starting', async () => {
    const fixture = createProvisionerFixture();
    const first = fixture.provisioner.ensure();
    const second = fixture.provisioner.ensure();

    await expect(first).resolves.toMatchObject({
      kind: 'ssh',
      sshConnectionId: 'ssh-1',
      socketPath: '/home/devuser/.emdash/workspace-server/run/workspace.sock',
    });
    await expect(second).resolves.toEqual(await first);
    expect(first).toBe(second);
    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
    expect(fixture.status('ssh-1')).toEqual({
      status: 'healthy',
      version: '1.2.3',
      startedAt: 1,
    });
    await fixture.dispose();
  });

  it('returns the cached target without re-dialing once provisioned', async () => {
    const fixture = createProvisionerFixture();
    const first = await fixture.provisioner.ensure();
    const second = await fixture.provisioner.ensure();

    expect(second).toBe(first);
    expect(fixture.dialOnce).toHaveBeenCalledTimes(1);
    await fixture.dispose();
  });

  it('re-verifies after drop() without republishing an identical healthy state', async () => {
    const fixture = createProvisionerFixture();
    await fixture.provisioner.ensure();

    const before = snapshot(fixture.model.runtime).revision;
    fixture.provisioner.drop();
    await fixture.provisioner.ensure();

    expect(fixture.dialOnce).toHaveBeenCalledTimes(2);
    expect(snapshot(fixture.model.runtime).revision).toBe(before);
    expect(fixture.status('ssh-1')).toMatchObject({ status: 'healthy' });
    await fixture.dispose();
  });

  it('installs and starts an absent daemon before returning a ready target', async () => {
    const fixture = createProvisionerFixture();
    fixture.dialOnce.mockRejectedValueOnce(new Error('socket missing'));

    await expect(fixture.provisioner.ensure()).resolves.toMatchObject({ kind: 'ssh' });

    expect(fixture.installer.install).toHaveBeenCalledOnce();
    expect(fixture.daemon.start).toHaveBeenCalledOnce();
    expect(fixture.daemon.restart).not.toHaveBeenCalled();
    expect(fixture.dialOnce).toHaveBeenCalledTimes(2);
    expect(fixture.status('ssh-1')).toEqual({
      status: 'healthy',
      version: '1.2.3',
      startedAt: 1,
    });
    await fixture.dispose();
  });

  it('starts an installed server that is not running without installing anything', async () => {
    const fixture = createProvisionerFixture({ installedVersion: '1.2.2' });
    fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));

    await expect(fixture.provisioner.ensure()).resolves.toMatchObject({ kind: 'ssh' });

    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.installer.availableVersion).not.toHaveBeenCalled();
    expect(fixture.daemon.start).toHaveBeenCalledOnce();
    expect(fixture.daemon.restart).not.toHaveBeenCalled();
    expect(fixture.status('ssh-1')).toMatchObject({ status: 'healthy' });
    await fixture.dispose();
  });

  it('immediately propagates SSH loss while waiting for a spawned child', async () => {
    const fixture = createProvisionerFixture({ installedVersion: '1.2.3' });
    const lost = new SshConnectionFailure(
      'transport',
      'SSH connection closed while opening streamlocal channel'
    );
    fixture.daemon.start.mockRejectedValue(new WorkspaceServerStartPendingError('still booting'));
    fixture.dialOnce.mockRejectedValueOnce(new Error('socket missing')).mockRejectedValueOnce(lost);
    await expect(fixture.provisioner.ensure()).rejects.toMatchObject({ cause: lost });
    expect(fixture.dialOnce).toHaveBeenCalledTimes(2);
    expect(fixture.daemon.start).toHaveBeenCalledOnce();
    await fixture.dispose();
  });

  it('does not probe after a definitive automatic launcher failure', async () => {
    const fixture = createProvisionerFixture({ installedVersion: '1.2.3' });
    const denied = new WorkspaceServerDaemonError('launcher: Permission denied');
    fixture.dialOnce.mockRejectedValueOnce(new Error('socket missing'));
    fixture.daemon.start.mockRejectedValue(denied);
    await expect(fixture.provisioner.ensure()).rejects.toMatchObject({
      code: 'daemon-start-failed',
      manualRecovery: false,
      cause: denied,
    });
    expect(fixture.dialOnce).toHaveBeenCalledOnce();
    await fixture.dispose();
  });

  it.each([
    ['an older protocol major', '12.2.0'],
    ['an unreadable manifest', undefined],
  ])(
    'installs the matching server over a stopped one with %s, as before',
    async (_name, protocolVersion) => {
      const fixture = createProvisionerFixture({ installedVersion: '0.1.17', protocolVersion });
      fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));

      await expect(fixture.provisioner.ensure()).resolves.toMatchObject({ kind: 'ssh' });

      expect(fixture.installer.installedManifest).toHaveBeenCalledWith(
        'ssh-1',
        expect.objectContaining({ home: '/home/devuser' }),
        '0.1.17',
        expect.any(AbortSignal)
      );
      expect(fixture.installer.install).toHaveBeenCalledOnce();
      expect(fixture.daemon.start).toHaveBeenCalledOnce();
      expect(fixture.status('ssh-1')).toMatchObject({ status: 'healthy' });
      await fixture.dispose();
    }
  );

  it('starts a stopped newer server of the same protocol major instead of downgrading it', async () => {
    const majorOnly = PROTOCOL_VERSION.split('.')[0];
    const fixture = createProvisionerFixture({
      installedVersion: '9.9.9',
      protocolVersion: `${majorOnly}.99.0`,
    });
    fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));

    await expect(fixture.provisioner.ensure()).resolves.toMatchObject({ kind: 'ssh' });

    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.installer.availableVersion).not.toHaveBeenCalled();
    expect(fixture.daemon.start).toHaveBeenCalledOnce();
    await fixture.dispose();
  });

  it('neither installs nor starts over a stopped server on a newer protocol major', async () => {
    const newer = `${Number(PROTOCOL_VERSION.split('.')[0]) + 1}.0.0`;
    const fixture = createProvisionerFixture({ installedVersion: '9.9.9', protocolVersion: newer });
    fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));

    const failure = await fixture.provisioner.ensure().catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'protocol-incompatible', manualRecovery: false });
    expect(
      translateHostPreparationError(hostRef('remote', 'ssh-1'), 'provisioning', failure)
    ).toMatchObject({ type: 'host-unavailable', reason: 'protocol-upgrade-client' });
    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('does not count starts that follow an explicit Connect or Retry', async () => {
    const clock = createManualClock(1_000);
    const fixture = createProvisionerFixture({ installedVersion: '1.2.3', clock });
    const stoppedAgain = (explicit: boolean) => {
      fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));
      fixture.provisioner.drop();
      return fixture.provisioner.ensure({ explicit });
    };

    for (let started = 1; started <= 5; started += 1) await stoppedAgain(true);
    for (let started = 1; started <= AUTOMATIC_START_LIMIT; started += 1)
      await expect(stoppedAgain(false)).resolves.toMatchObject({ kind: 'ssh' });
    await expect(stoppedAgain(false)).rejects.toMatchObject({ manualRecovery: true });

    expect(fixture.daemon.start).toHaveBeenCalledTimes(5 + AUTOMATIC_START_LIMIT);
    await fixture.dispose();
  });

  it('repairs a tampered current link by installing, as for an unreadable manifest', async () => {
    const fixture = createProvisionerFixture();
    fixture.installer.installedVersion.mockRejectedValueOnce(
      new WorkspaceServerInstallError(
        'install-failed',
        'The managed workspace-server current link points outside versions/: /tmp/x'
      )
    );
    fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));

    await expect(fixture.provisioner.ensure()).resolves.toMatchObject({ kind: 'ssh' });

    expect(fixture.installer.install).toHaveBeenCalledOnce();
    expect(fixture.daemon.start).toHaveBeenCalledOnce();
    await fixture.dispose();
  });

  it.each([
    ['an unreadable manifest', undefined, 'damaged'],
    ['an older protocol major', '12.2.0', 'stopped'],
  ])(
    'bounds repeated install-and-start over a stopped server with %s',
    async (_name, protocolVersion, message) => {
      const clock = createManualClock(1_000);
      const fixture = createProvisionerFixture({
        installedVersion: '0.1.17',
        protocolVersion,
        clock,
      });
      const stoppedAgain = () => {
        fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));
        fixture.provisioner.drop();
        return fixture.provisioner.ensure();
      };

      for (let started = 1; started <= AUTOMATIC_START_LIMIT; started += 1) {
        await expect(stoppedAgain()).resolves.toMatchObject({ kind: 'ssh' });
        await clock.advanceBy(60_000);
      }
      await expect(stoppedAgain()).rejects.toMatchObject({
        code: 'daemon-start-failed',
        manualRecovery: true,
        message: expect.stringContaining(message),
      });
      expect(fixture.daemon.start).toHaveBeenCalledTimes(AUTOMATIC_START_LIMIT);
      expect(fixture.installer.install).toHaveBeenCalledTimes(AUTOMATIC_START_LIMIT);
      await fixture.dispose();
    }
  );

  it('leaves a running server that does not answer in time alone', async () => {
    const fixture = createProvisionerFixture({ installedVersion: '1.2.3' });
    fixture.dialOnce.mockRejectedValueOnce(new TimeoutError(5_000));

    await expect(fixture.provisioner.ensure()).resolves.toMatchObject({ kind: 'ssh' });

    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.installer.installedManifest).not.toHaveBeenCalled();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
    expect(fixture.daemon.restart).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('stops starting a server that keeps stopping until an explicit retry', async () => {
    const clock = createManualClock(1_000);
    const fixture = createProvisionerFixture({ installedVersion: '1.2.3', clock });
    const stoppedAgain = async (explicit = false) => {
      fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));
      fixture.provisioner.drop();
      return fixture.provisioner.ensure({ explicit });
    };

    for (let started = 1; started <= AUTOMATIC_START_LIMIT; started += 1) {
      await expect(stoppedAgain()).resolves.toMatchObject({ kind: 'ssh' });
      await clock.advanceBy(60_000);
    }
    expect(fixture.daemon.start).toHaveBeenCalledTimes(AUTOMATIC_START_LIMIT);

    await expect(stoppedAgain()).rejects.toMatchObject({
      code: 'daemon-start-failed',
      manualRecovery: true,
    });
    expect(fixture.daemon.start).toHaveBeenCalledTimes(AUTOMATIC_START_LIMIT);
    expect(fixture.status('ssh-1')).toMatchObject({ status: 'failed' });
    expect(fixture.logger.warn).toHaveBeenCalledOnce();

    // The supervisor stops on that failure; the next ensure comes from an explicit retry, after
    // which automatic starts have their full bound again.
    await expect(stoppedAgain(true)).resolves.toMatchObject({ kind: 'ssh' });
    for (let started = 1; started <= AUTOMATIC_START_LIMIT; started += 1)
      await expect(stoppedAgain()).resolves.toMatchObject({ kind: 'ssh' });
    await expect(stoppedAgain()).rejects.toMatchObject({ manualRecovery: true });
    expect(fixture.daemon.start).toHaveBeenCalledTimes(2 * AUTOMATIC_START_LIMIT + 1);
    expect(fixture.installer.install).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('forgets automatic starts older than the window', async () => {
    const clock = createManualClock(1_000);
    const fixture = createProvisionerFixture({ installedVersion: '1.2.3', clock });

    for (let started = 1; started <= AUTOMATIC_START_LIMIT + 2; started += 1) {
      fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));
      fixture.provisioner.drop();
      await expect(fixture.provisioner.ensure()).resolves.toMatchObject({ kind: 'ssh' });
      await clock.advanceBy(AUTOMATIC_START_WINDOW_MS / AUTOMATIC_START_LIMIT);
    }

    expect(fixture.daemon.start).toHaveBeenCalledTimes(AUTOMATIC_START_LIMIT + 2);
    await fixture.dispose();
  });

  it('requires an explicit server upgrade without restarting sessions', async () => {
    const fixture = createProvisionerFixture();
    fixture.dialOnce.mockRejectedValueOnce(
      new WorkspaceServerProtocolError({
        type: 'protocol-incompatible',
        action: 'upgrade-server',
        clientProtocolVersion: '5.0.0',
        serverProtocolVersion: '4.0.0',
      })
    );

    await expect(fixture.provisioner.ensure()).rejects.toMatchObject({
      code: 'protocol-incompatible',
    });

    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.daemon.restart).not.toHaveBeenCalled();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('dev auto-updates a compatible running daemon when its channel pointer advertises a newer version', async () => {
    const fixture = createProvisionerFixture({ devAutoUpdate: true });
    fixture.installer.availableVersion.mockResolvedValue('1.2.4-dev.abc123');
    fixture.dialOnce
      .mockResolvedValueOnce(handshake('1.2.3'))
      .mockResolvedValueOnce(handshake('1.2.4-dev.abc123'));

    await fixture.provisioner.ensure();

    expect(fixture.installer.availableVersion).toHaveBeenCalledWith(
      'ssh-1',
      expect.any(AbortSignal)
    );
    expect(fixture.installer.install).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: 'ssh-1',
        signal: expect.any(AbortSignal),
        version: '1.2.4-dev.abc123',
      })
    );
    expect(fixture.daemon.restart).toHaveBeenCalledOnce();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
    expect(fixture.status('ssh-1')).toMatchObject({
      status: 'healthy',
      version: '1.2.4-dev.abc123',
    });
    await fixture.dispose();
  });

  it('dev auto-update leaves matching running daemons alone', async () => {
    const fixture = createProvisionerFixture({ devAutoUpdate: true });
    fixture.installer.availableVersion.mockResolvedValue('1.2.3');

    await fixture.provisioner.ensure();

    expect(fixture.installer.availableVersion).toHaveBeenCalledOnce();
    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.daemon.restart).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('dev auto-update bypasses the provisioned target cache', async () => {
    const fixture = createProvisionerFixture({ devAutoUpdate: true });
    await fixture.provisioner.ensure();
    await fixture.provisioner.ensure();

    expect(fixture.dialOnce).toHaveBeenCalledTimes(2);
    expect(fixture.installer.availableVersion).toHaveBeenCalledTimes(2);
    await fixture.dispose();
  });

  it('dev auto-update treats latest-version resolution failures as non-fatal', async () => {
    const fixture = createProvisionerFixture({ devAutoUpdate: true });
    fixture.installer.availableVersion.mockRejectedValue(new Error('metadata unavailable'));

    await fixture.provisioner.ensure();

    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.daemon.restart).not.toHaveBeenCalled();
    expect(fixture.logger.warn).toHaveBeenCalledWith(
      'Could not resolve latest workspace-server dev version',
      expect.objectContaining({ connectionId: 'ssh-1' })
    );
    expect(fixture.status('ssh-1')).toMatchObject({ status: 'healthy', version: '1.2.3' });
    await fixture.dispose();
  });

  it('publishes typed failures and keeps them observable', async () => {
    const fixture = createProvisionerFixture();
    fixture.dialOnce.mockRejectedValueOnce(new Error('socket missing'));
    fixture.installer.install.mockRejectedValue(
      new WorkspaceServerInstallError('unsupported-platform', 'musl is unsupported')
    );

    await expect(fixture.provisioner.ensure()).rejects.toMatchObject({
      code: 'unsupported-platform',
    });
    expect(fixture.status('ssh-1')).toMatchObject({
      status: 'failed',
      error: { code: 'unsupported-platform' },
    });
    await fixture.dispose();
  });

  it('rejects Windows before dialing or starting POSIX provisioning', async () => {
    const fixture = createProvisionerFixture({ platform: 'win32' });

    await expect(fixture.provisioner.ensure()).rejects.toMatchObject({
      code: 'unsupported-platform',
      message: 'Windows SSH hosts are not supported',
    });
    expect(fixture.status('ssh-1')).toMatchObject({
      status: 'failed',
      error: { code: 'unsupported-platform' },
    });
    expect(fixture.dialOnce).not.toHaveBeenCalled();
    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.installer.availableVersion).not.toHaveBeenCalled();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
    expect(fixture.daemon.restart).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('cancels an in-flight host probe and removes its stale state', async () => {
    const fixture = createProvisionerFixture({ blockHostProbe: true });
    const pending = fixture.provisioner.ensure();
    const rejected = expect(pending).rejects.toThrow('cancelled for ssh-1');
    await Promise.resolve();

    await fixture.provisioner.cancel();

    await rejected;
    expect(fixture.status('ssh-1')).toBeUndefined();
    await fixture.dispose();
  });

  it('does not enter the install path when the initial dial is cancelled', async () => {
    const fixture = createProvisionerFixture({ blockDial: true });
    const pending = fixture.provisioner.ensure();
    const rejected = expect(pending).rejects.toThrow('cancelled for ssh-1');
    await Promise.resolve();

    await fixture.provisioner.cancel();

    await rejected;
    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('does not start a daemon or overwrite replacement state after a cancelled install finishes', async () => {
    const fixture = createProvisionerFixture();
    const installed = deferred<string>();
    const installing = deferred<void>();
    fixture.dialOnce.mockRejectedValueOnce(new Error('socket missing'));
    fixture.installer.install.mockImplementationOnce(() => {
      installing.resolve();
      return installed.promise;
    });
    const pending = fixture.provisioner.ensure();
    const rejected = expect(pending).rejects.toThrow('cancelled for ssh-1');
    await installing.promise;
    const cancelling = fixture.provisioner.cancel();

    fixture.dialOnce.mockResolvedValue(handshake('2.0.0'));
    const replacement = await fixture.provisioner.ensure();
    installed.resolve('1.2.3');
    await cancelling;
    await rejected;

    expect(fixture.daemon.start).not.toHaveBeenCalled();
    expect(fixture.status('ssh-1')).toMatchObject({ status: 'healthy', version: '2.0.0' });
    await expect(fixture.provisioner.ensure()).resolves.toBe(replacement);
    expect(fixture.dialOnce).toHaveBeenCalledTimes(2);
    await fixture.dispose();
  });

  it('rejects cached access after its Host scope is disposed', async () => {
    const fixture = createProvisionerFixture();
    await fixture.provisioner.ensure();
    await fixture.dispose();

    await expect(fixture.provisioner.ensure()).rejects.toBeDefined();
    expect(fixture.dialOnce).toHaveBeenCalledOnce();
  });
});

function createProvisionerFixture(
  options: {
    blockDial?: boolean;
    blockHostProbe?: boolean;
    devAutoUpdate?: boolean;
    platform?: 'posix' | 'win32';
    installedVersion?: string;
    protocolVersion?: string;
    clock?: ManualClock;
  } = {}
) {
  const scope = createScope({ label: 'workspace-server-provisioner-test' });
  const model = new HostStateModel();
  const hostProbe = vi.fn((signal?: AbortSignal) => {
    if (!options.blockHostProbe) {
      return Promise.resolve(
        options.platform === 'win32'
          ? ({ platform: 'win32' } as const)
          : ({ platform: 'posix', home: '/home/devuser' } as const)
      );
    }
    return new Promise<never>((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
        { once: true }
      );
    });
  });
  let current = options.installedVersion;
  const installer = {
    install: vi.fn(async () => (current = '1.2.3')),
    availableVersion: vi.fn(async () => '1.2.3'),
    installedVersion: vi.fn(async (): Promise<string | undefined> => current),
    installedManifest: vi.fn(async (): Promise<{ protocolMajor: number } | { damaged: string }> => {
      const declared = 'protocolVersion' in options ? options.protocolVersion : PROTOCOL_VERSION;
      return declared === undefined
        ? { damaged: 'version 0.1.17 has no manifest.json' }
        : { protocolMajor: Number(declared.split('.')[0]) };
    }),
  };
  const daemon = {
    start: vi.fn(async () => {}),
    restart: vi.fn(async () => {}),
  };
  const dialOnce = vi.fn((_target, dialOptions: { signal: AbortSignal }) => {
    if (!options.blockDial) return Promise.resolve(handshake(current));
    return new Promise<never>((_resolve, reject) => {
      dialOptions.signal.addEventListener(
        'abort',
        () =>
          reject(
            dialOptions.signal.reason instanceof Error
              ? dialOptions.signal.reason
              : new Error('aborted')
          ),
        { once: true }
      );
    });
  });
  const logger = { warn: vi.fn() };
  const provisioner = new WorkspaceServerProvisioner({
    connectionId: 'ssh-1',
    scope,
    host: { probe: hostProbe } as never,
    installer: installer as never,
    daemon: daemon as never,
    model,
    wire: { dialOnce },
    devAutoUpdate: options.devAutoUpdate,
    logger,
    clock: options.clock,
  });

  return {
    provisioner,
    installer,
    daemon,
    dialOnce,
    logger,
    model,
    status(connectionId: string) {
      return model.snapshot()[connectionId];
    },
    async dispose() {
      model.dispose();
      await scope.dispose();
    },
  };
}

function handshake(appVersion = '1.2.3'): WireInitializeResult {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agreedVersion: PROTOCOL_VERSION,
    agreedMinor: 0,
    server: { appVersion, daemonId: 'daemon', startedAt: 1 },
  };
}

/**
 * What a stopped server's installation leads to, with the real installer reading a fake remote
 * (#3582 review). The desktop installs 1.2.3 on its own protocol major.
 */
describe('WorkspaceServerProvisioner with a stopped server: manifest read × installed version', () => {
  const major = Number(PROTOCOL_VERSION.split('.')[0]);
  const ok = (stdout: string, exitCode = 0, stderr = '') => ({ stdout, stderr, exitCode });
  // What a framed control-plane read prints, after a login-shell banner.
  const framed = (output: string, status = '0') =>
    ok(`banner\n${CONTROL_READ_FRAME} begin\n${output}\n${CONTROL_READ_FRAME} end ${status}\n`);
  const manifestOf = (protocolVersion: string) => framed(JSON.stringify({ protocolVersion }));
  const failure = (name: string, message: string) => () =>
    Promise.reject(Object.assign(new Error(message), { name }));
  const reads = {
    'ok, same major': () => manifestOf(`${major}.0.0`),
    'ok, older major': () => manifestOf(`${major - 1}.0.0`),
    'ok, newer major': () => manifestOf(`${major + 1}.0.0`),
    timeout: failure('SshExecTimeoutError', 'SSH command timed out after 5000ms'),
    'connection lost': failure('Error', 'Not connected'),
    'no complete frame': () => ok(`banner\n${CONTROL_READ_FRAME} begin\n{"protocol`, 1),
    'exit 127': () => framed('', '127'),
    'file missing': () => framed('', 'missing'),
    'not a regular file': () => framed('', 'not-regular'),
    oversized: () => framed(`{"protocolVersion":"${major}.0.0"}${' '.repeat(16 * 1_024)}`),
    unparsable: () => framed('{'),
  } as const;
  type Read = keyof typeof reads;
  type Expected =
    | 'start'
    | 'install and start'
    | 'retry'
    | 'update Emdash'
    | 'damaged, kept'
    | 'missing head';
  const transient: Read[] = ['timeout', 'connection lost', 'no complete frame'];
  const damaged: Read[] = ['file missing', 'not a regular file', 'oversized', 'unparsable'];
  const versions = { older: '1.0.0', same: '1.2.3', newer: '9.9.9' } as const;
  const expected = (read: Read, installed: keyof typeof versions): Expected => {
    if (read === 'ok, same major') return 'start';
    if (read === 'ok, older major') return 'install and start';
    if (read === 'ok, newer major') return 'update Emdash';
    if (read === 'exit 127') return 'missing head';
    if (transient.includes(read)) return 'retry';
    if (damaged.includes(read))
      return installed === 'newer' ? 'damaged, kept' : 'install and start';
    throw new Error(read);
  };
  const cases = (Object.keys(reads) as Read[]).flatMap((read) =>
    (Object.keys(versions) as (keyof typeof versions)[]).map(
      (installed) => [read, installed, expected(read, installed)] as const
    )
  );

  it.each(cases)('read %s, installed %s → %s', async (read, installed, outcome) => {
    const scope = createScope({ label: 'provisioner-table' });
    const model = new HostStateModel();
    const remote = { installs: [] as string[], starts: 0 };
    const proxy = {
      exec: vi.fn(async (command: { command: string; args: string[] }) => {
        // After an install, `current` points at the installed version.
        if (command.args[1]?.includes('readlink'))
          return framed(`versions/${remote.installs.length > 0 ? '1.2.3' : versions[installed]}\n`);
        if (command.args[1]?.includes('head')) return await reads[read]();
        if (command.args[1]?.includes('curl -fsSL -- "$1"'))
          return framed(
            JSON.stringify({ artifactVersion: '1.2.3', protocolVersion: PROTOCOL_VERSION })
          );
        if (command.args[1]?.includes('trap cleanup')) {
          remote.installs.push(command.args.slice(4).join(' '));
          return ok('');
        }
        if (command.args[0] === 'start') {
          remote.starts += 1;
          return ok('');
        }
        throw new Error(`unexpected ${command.command}`);
      }),
    };
    const installer = new WorkspaceServerInstaller({
      ssh: { ensureProxy: async () => proxy as never },
    });
    const dialOnce = vi
      .fn()
      .mockRejectedValueOnce(new Error('open failed: connect failed'))
      .mockImplementation(async () =>
        handshake(remote.installs.length ? '1.2.3' : versions[installed])
      );
    const provisioner = new WorkspaceServerProvisioner({
      connectionId: 'ssh-1',
      scope,
      host: { probe: async () => ({ platform: 'posix', home: '/home/devuser' }) } as never,
      installer,
      daemon: { start: async () => void (remote.starts += 1) } as never,
      model,
      wire: { dialOnce },
    });

    const result = await provisioner.ensure().then(
      () => undefined,
      (error: unknown) => error
    );

    switch (outcome) {
      case 'start':
        expect(result).toBeUndefined();
        expect(remote.installs).toEqual([]);
        expect(remote.starts).toBe(1);
        break;
      case 'install and start':
        expect(result).toBeUndefined();
        expect(remote.installs).toHaveLength(1);
        expect(remote.installs[0]).toMatch(/ 1\.2\.3$/);
        expect(remote.starts).toBe(1);
        break;
      case 'retry':
        expect(result).toMatchObject({ code: 'connection-failed', manualRecovery: false });
        expect(remote.installs).toEqual([]);
        expect(remote.starts).toBe(0);
        break;
      case 'update Emdash':
        expect(
          translateHostPreparationError(hostRef('remote', 'ssh-1'), 'provisioning', result)
        ).toMatchObject({ reason: 'protocol-upgrade-client' });
        expect(remote.installs).toEqual([]);
        expect(remote.starts).toBe(0);
        break;
      case 'missing head':
        expect(result).toMatchObject({
          code: 'daemon-start-failed',
          manualRecovery: true,
          message: expect.stringContaining('no `head` command'),
        });
        expect(remote.installs).toEqual([]);
        expect(remote.starts).toBe(0);
        break;
      case 'damaged, kept':
        expect(result).toMatchObject({
          code: 'daemon-start-failed',
          manualRecovery: true,
          message: expect.stringMatching(/damaged .*9\.9\.9 is newer than 1\.2\.3.*not replaced/),
        });
        expect(remote.installs).toEqual([]);
        expect(remote.starts).toBe(0);
        break;
    }
    model.dispose();
    await scope.dispose();
  });

  it('a damaged newer installation whose channel pointer cannot be read is kept, not retried forever', async () => {
    const fixture = createProvisionerFixture({
      installedVersion: '9.9.9',
      protocolVersion: undefined,
    });
    fixture.installer.availableVersion.mockRejectedValueOnce(
      new WorkspaceServerInstallError('artifact-download-failed', 'The channel pointer is invalid')
    );
    fixture.dialOnce.mockRejectedValueOnce(new Error('open failed'));

    await expect(fixture.provisioner.ensure()).rejects.toMatchObject({
      code: 'artifact-download-failed',
    });
    expect(fixture.installer.install).not.toHaveBeenCalled();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('the review repro: a manifest read that times out never downgrades a newer major', async () => {
    const scope = createScope({ label: 'provisioner-review-repro' });
    const model = new HostStateModel();
    const install = vi.fn();
    const proxy = {
      exec: vi.fn(async (command: { command: string; args: string[] }) => {
        if (command.args[1]?.includes('readlink')) return framed('versions/9.9.9\n');
        if (command.args[1]?.includes('curl -fsSL -- "$1"'))
          return framed(
            JSON.stringify({ artifactVersion: '1.2.3', protocolVersion: PROTOCOL_VERSION })
          );
        if (command.args[1]?.includes('trap cleanup')) {
          install(command.args);
          return ok('');
        }
        throw Object.assign(new Error('SSH command timed out after 5000ms'), {
          name: 'SshExecTimeoutError',
        });
      }),
    };
    const provisioner = new WorkspaceServerProvisioner({
      connectionId: 'ssh-1',
      scope,
      host: { probe: async () => ({ platform: 'posix', home: '/home/devuser' }) } as never,
      installer: new WorkspaceServerInstaller({ ssh: { ensureProxy: async () => proxy as never } }),
      daemon: { start: vi.fn() } as never,
      model,
      wire: { dialOnce: vi.fn().mockRejectedValue(new Error('open failed: connect failed')) },
    });

    await expect(provisioner.ensure()).rejects.toMatchObject({ code: 'connection-failed' });
    expect(install).not.toHaveBeenCalled();
    model.dispose();
    await scope.dispose();
  });
});
