import { PROTOCOL_VERSION, type WireInitializeResult } from '@emdash/core/workspace-server';
import { createScope } from '@emdash/shared/concurrency';
import { TimeoutError } from '@emdash/shared/scheduling';
import { deferred } from '@emdash/shared/testing';
import { defineContract } from '@emdash/wire/rpc';
import { peek } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import { hostsContract } from '../api/contract';
import { RemoteHostWorkspaceServer } from './remote-host-workspace-server';
import { HostStateModel } from './state-model';
import { WorkspaceServerProtocolError } from './workspace-server/connect/protocol';

describe('RemoteHostWorkspaceServer', () => {
  describe('renderer call deadlines', () => {
    function setup() {
      vi.useFakeTimers();
      const fixture = createFixture();
      const { installServer, startServer, restartServer, updateServer } = hostsContract;
      const hosts = defineContract({ installServer, startServer, restartServer, updateServer });
      const wire = createTestWire(defineContract({ hosts }), {
        hosts: {
          installServer: () => fixture.operations.install(),
          startServer: () => fixture.operations.start(),
          restartServer: () => fixture.operations.restart(),
          updateServer: () => fixture.operations.update(),
        },
      });
      onTestFinished(async () => {
        await wire.dispose();
        await fixture.dispose();
        vi.useRealTimers();
      });
      fixture.wire.dialOnce.mockRejectedValue(new Error('socket not listening'));
      return { client: wire.client.hosts, dial: fixture.wire.dialOnce };
    }

    it.each(['installServer', 'startServer', 'restartServer', 'updateServer'] as const)(
      '%s resolves when the server answers after 40 seconds',
      async (action) => {
        const { client, dial } = setup();
        const result = client[action]({ connectionId: 'ssh-1' }).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(40_000);
        dial.mockResolvedValue(handshake());
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await result).toBeUndefined();
      }
    );

    it('surfaces the operation deadline once, with its last probe error', async () => {
      const { client } = setup();
      const failed = vi.fn();
      const result = client.restartServer({ connectionId: 'ssh-1' }).catch(failed);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(failed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          message: 'Operation timed out after 120000ms: socket not listening',
        })
      );
    });
  });

  it('exposes server state and clears an observed state when its owner is disposed', async () => {
    const fixture = createFixture();
    await fixture.operations.refresh();
    expect(peek(fixture.operations.state)).toMatchObject({ status: 'healthy' });
    await fixture.dispose();
    expect(peek(fixture.operations.state)).toBeUndefined();
  });

  it('coalesces equal actions and cancels queued actions when its owner is disposed', async () => {
    const fixture = createFixture();
    const entered = deferred<void>();
    const release = deferred<void>();
    fixture.installer.install.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return '1.2.3';
    });
    const install = fixture.operations.install();
    expect(fixture.operations.install()).toBe(install);
    const stop = fixture.operations.stop();
    const cancelled = Promise.all([
      expect(install).rejects.toBeDefined(),
      expect(stop).rejects.toBeDefined(),
    ]);
    await entered.promise;
    await fixture.dispose();
    await cancelled;
    release.resolve();
    expect(fixture.daemon.stop).not.toHaveBeenCalled();
    expect(fixture.daemon.start).not.toHaveBeenCalled();
  });

  it('reports a missing installation without dialing the workspace server', async () => {
    const fixture = createFixture();
    fixture.installer.installedVersion.mockResolvedValueOnce(undefined);

    await fixture.operations.refresh();

    expect(fixture.status('ssh-1')).toEqual({ status: 'not-installed' });
    expect(fixture.wire.dialOnce).not.toHaveBeenCalled();
    await fixture.dispose();
  });

  it('reports an installed but unreachable workspace server as stopped', async () => {
    const fixture = createFixture();
    fixture.wire.dialOnce.mockRejectedValueOnce(
      new Error('(SSH) Channel open failure: open failed')
    );

    await fixture.operations.refresh();

    expect(fixture.status('ssh-1')).toEqual({
      status: 'stopped',
      version: '1.2.3',
      latestVersion: '1.2.4',
      updateAvailable: true,
    });
    await fixture.dispose();
  });

  it.each([
    ['a dial timeout', new TimeoutError(5_000)],
    ['an SSH disconnect', new SshConnectionFailure('transport', 'SSH connection dropped')],
  ])('%s as a failed refresh instead of stopped', async (_name, error) => {
    const fixture = createFixture();
    fixture.wire.dialOnce.mockRejectedValueOnce(error);

    await expect(fixture.operations.refresh()).resolves.toBeUndefined();

    expect(fixture.status('ssh-1')).toMatchObject({ status: 'failed' });
    expect(fixture.status('ssh-1')?.status).not.toBe('stopped');
    await fixture.dispose();
  });

  it('publishes handshake metadata and the latest available version for a healthy server', async () => {
    const fixture = createFixture();

    await fixture.operations.refresh();

    expect(fixture.status('ssh-1')).toEqual({
      status: 'healthy',
      version: '1.2.3',
      latestVersion: '1.2.4',
      updateAvailable: true,
      startedAt: 100,
    });
    await fixture.dispose();
  });

  it('publishes protocol incompatibility as a running server with a typed error', async () => {
    const fixture = createFixture();
    fixture.wire.dialOnce.mockRejectedValueOnce(protocolError('upgrade-server'));

    await fixture.operations.refresh();

    expect(fixture.status('ssh-1')).toMatchObject({
      status: 'healthy',
      version: '1.2.3',
      latestVersion: '1.2.4',
      updateAvailable: true,
      error: { code: 'protocol-upgrade-server' },
    });
    await fixture.dispose();
  });

  it('preserves the running lifecycle when restart hits a protocol incompatibility', async () => {
    const fixture = createFixture();
    fixture.wire.dialOnce.mockRejectedValueOnce(protocolError('upgrade-client'));

    await expect(fixture.operations.restart()).rejects.toBeInstanceOf(WorkspaceServerProtocolError);

    expect(fixture.status('ssh-1')).toMatchObject({
      status: 'healthy',
      version: '1.2.3',
      error: { code: 'protocol-upgrade-client' },
    });
    await fixture.dispose();
  });

  it('preserves a cached latest version when forced resolution fails', async () => {
    const fixture = createFixture();
    await fixture.operations.refresh();
    fixture.installer.availableVersion.mockRejectedValueOnce(new Error('metadata unavailable'));

    await fixture.operations.refresh({ force: true });

    expect(fixture.status('ssh-1')).toEqual({
      status: 'healthy',
      version: '1.2.3',
      latestVersion: '1.2.4',
      updateAvailable: true,
      startedAt: 100,
    });
    await fixture.dispose();
  });

  it('publishes an older fallback version without offering a downgrade', async () => {
    const fixture = createFixture();
    fixture.installer.installedVersion.mockResolvedValue('1.2.4-canary.42');
    fixture.installer.availableVersion.mockResolvedValue('1.2.3');
    fixture.wire.dialOnce.mockResolvedValue(handshake('1.2.4-canary.42'));

    await fixture.operations.refresh();

    expect(fixture.status('ssh-1')).toEqual({
      status: 'healthy',
      version: '1.2.4-canary.42',
      latestVersion: '1.2.3',
      startedAt: 100,
    });
    await fixture.dispose();
  });

  it('caches latest-version checks unless refresh is forced', async () => {
    const fixture = createFixture();
    fixture.installer.availableVersion
      .mockResolvedValueOnce('1.2.4')
      .mockResolvedValueOnce('1.2.5');

    await fixture.operations.refresh();
    await fixture.operations.refresh();
    expect(fixture.installer.availableVersion).toHaveBeenCalledOnce();
    expect(fixture.status('ssh-1')?.latestVersion).toBe('1.2.4');

    await fixture.operations.refresh({ force: true });

    expect(fixture.installer.availableVersion).toHaveBeenCalledTimes(2);
    expect(fixture.status('ssh-1')?.latestVersion).toBe('1.2.5');
    await fixture.dispose();
  });

  it('invalidates the wire client before stopping the daemon', async () => {
    const fixture = createFixture();

    await fixture.operations.stop();

    expect(fixture.provision.drop).toHaveBeenCalledWith();
    expect(fixture.wire.invalidateConnection).toHaveBeenCalledWith('ssh-1');
    expect(fixture.daemon.stop).toHaveBeenCalledOnce();
    expect(fixture.status('ssh-1')).toEqual({ status: 'stopped', version: '1.2.3' });
    await fixture.dispose();
  });

  it.each([
    ['install', true],
    ['start', true],
    ['restart', true],
    ['update', true],
    ['stop', false],
    ['refresh', false],
  ] as const)('%s resets the automatic-start bound: %s', async (action, resets) => {
    const fixture = createFixture();

    await fixture.operations[action]();

    expect(fixture.provision.resetAutomaticStarts).toHaveBeenCalledTimes(resets ? 1 : 0);
    await fixture.dispose();
  });

  it.each(['refresh', 'install', 'start', 'stop', 'restart', 'update'] as const)(
    'rejects Windows before the explicit %s operation runs POSIX work',
    async (action) => {
      const fixture = createFixture({ platform: 'win32' });

      await expect(fixture.operations[action]()).rejects.toMatchObject({
        code: 'unsupported-platform',
        message: 'Windows SSH hosts are not supported',
      });
      expect(fixture.status('ssh-1')).toMatchObject({
        status: 'failed',
        error: { code: 'unsupported-platform' },
      });
      expect(fixture.installer.installedVersion).not.toHaveBeenCalled();
      expect(fixture.installer.availableVersion).not.toHaveBeenCalled();
      expect(fixture.installer.install).not.toHaveBeenCalled();
      expect(fixture.daemon.start).not.toHaveBeenCalled();
      expect(fixture.daemon.stop).not.toHaveBeenCalled();
      expect(fixture.wire.dialOnce).not.toHaveBeenCalled();
      expect(fixture.wire.invalidateConnection).not.toHaveBeenCalled();
      await fixture.dispose();
    }
  );
});

function createFixture(options: { platform?: 'posix' | 'win32' } = {}) {
  const scope = createScope({ label: 'host-server-operations-test' });
  const state = new HostStateModel();
  const host = {
    probe: vi.fn(async () =>
      options.platform === 'win32'
        ? ({ platform: 'win32' } as const)
        : ({ platform: 'posix', home: '/home/devuser' } as const)
    ),
  };
  const installer = {
    installedVersion: vi.fn(async () => '1.2.3' as string | undefined),
    availableVersion: vi.fn(async () => '1.2.4'),
    install: vi.fn(async () => '1.2.3'),
  };
  const daemon = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  };
  const wire = {
    dialOnce: vi.fn(async () => handshake()),
    invalidateConnection: vi.fn(async () => {}),
  };
  const provision = {
    drop: vi.fn(),
    resetAutomaticStarts: vi.fn(),
  };
  const operations = new RemoteHostWorkspaceServer({
    connectionId: 'ssh-1',
    scope,
    state,
    host,
    installer,
    daemon,
    wire,
    provision,
  });

  return {
    operations,
    installer,
    daemon,
    wire,
    provision,
    status(connectionId: string) {
      return state.get(connectionId);
    },
    async dispose() {
      state.dispose();
      await scope.dispose();
    },
  };
}

function protocolError(action: 'upgrade-client' | 'upgrade-server'): WorkspaceServerProtocolError {
  return new WorkspaceServerProtocolError({
    type: 'protocol-incompatible',
    action,
    clientProtocolVersion: '2.0.0',
    serverProtocolVersion: '1.0.0',
  });
}

function handshake(appVersion = '1.2.3'): WireInitializeResult {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agreedVersion: PROTOCOL_VERSION,
    agreedMinor: 0,
    server: {
      appVersion,
      daemonId: 'daemon-1',
      startedAt: 100,
    },
  };
}
