import { hostRef } from '@emdash/core/primitives/host/api';
import { PROTOCOL_VERSION } from '@emdash/core/workspace-server';
import { createScope } from '@emdash/shared/concurrency';
import { redactAll } from '@emdash/shared/logger';
import { systemClock } from '@emdash/shared/scheduling';
import { peek } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import type { SshConnectionManager } from '@core/primitives/ssh/api/node/ssh-connection-manager';
import { createHostService, type HostServiceEntry } from './host-service';
import { HostStateModel } from './state-model';
import { createFaultPeer, observePromise } from './testing/connection-supervisor-fixture';
import { CONTROL_READ_FRAME } from './workspace-server/provision/installer';

const initial = {
  running: true,
  starts: 0,
  installs: 0,
  slowStart: false,
  installDelay: 0,
  exit: 0,
  dials: 0,
  channelFailure: false,
};
const remote = { ...initial };
const sshCall = vi.fn<(_: 'start' | 'stop' | 'probe') => void>();
let link: AbortController;
let peer: ReturnType<typeof createFaultPeer>;

// The SSH stream-local channel to the daemon socket: open while the fake daemon runs.
vi.mock('./workspace-server/connect/ssh-streamlocal-transport', () => ({
  openSshWorkspaceServerTransport: async () => {
    remote.dials++;
    sshCall('probe');
    if (!remote.running)
      throw new Error(
        remote.channelFailure ? '(SSH) Channel open failure: open failed' : 'open failed: connect failed'
      );
    return await peer.openTransport();
  },
}));

const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
const failed = (exitCode: number, stderr: string) => ({ stdout: '', stderr, exitCode });
const framed = (output: string) =>
  ok(`${CONTROL_READ_FRAME} begin\n${output}\n${CONTROL_READ_FRAME} end 0\n`);

/** The remote side of the control plane: probe, layout, manifest, launcher and installer. */
const proxy = {
  get connectionSignal() {
    return link.signal;
  },
  isConnected: true,
  exec: vi.fn(
    async (command: { command: string; args: string[] }, options?: { signal?: AbortSignal }) => {
      if (command.args[1]?.includes('uname -s')) return framed('Linux\n');
      if (command.args[1]?.includes('"$HOME"')) return framed('/home/dev');
      if (command.args[1]?.includes('curl -fsSL -- "$1"'))
        return framed(
          JSON.stringify({ artifactVersion: '1.2.3', protocolVersion: PROTOCOL_VERSION })
        );
      if (command.args[1]?.includes('trap cleanup')) {
        if (remote.installDelay)
          await systemClock.sleep(remote.installDelay, { signal: options?.signal });
        remote.installs += 1;
        return ok('');
      }
      if (command.args[1]?.includes('readlink'))
        return framed(`versions/${remote.installs ? '1.2.3' : '1.0.0'}\n`);
      if (command.command.endsWith('bin/emdash-workspace-server')) {
        if (command.args[0] === 'start') {
          sshCall('start');
          remote.starts += 1;
          if (remote.exit) return failed(remote.exit, 'Permission denied');
          if (remote.slowStart) {
            // 0.1.20 start exits nonzero after its five-second health check; serve is detached.
            await systemClock.sleep(5_000, { signal: options?.signal });
            return failed(
              1,
              redactAll(`workspace-server failed: connect ENOENT ${command.args[2]}`)
            );
          }
          remote.running = true;
        } else if (command.args[0] === 'stop') {
          sshCall('stop');
          remote.running = false;
        }
        return ok('');
      }
      // The manifest read.
      return framed(JSON.stringify({ version: '1.2.3', protocolVersion: PROTOCOL_VERSION }));
    }
  ),
};

/**
 * The composed Host service with only SSH and the daemon faked (#3582): its wiring of the
 * provisioner into the supervisor decides whether a stopped server is started, and whether a
 * start counts toward the automatic bound.
 */
describe('Host service when the workspace server stops', () => {
  let scope: ReturnType<typeof createScope>;
  let stateModel: HostStateModel;
  let entry: HostServiceEntry;
  const warn = vi.fn();
  const establish = vi.fn(async () => proxy as never);

  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(remote, initial);
    establish.mockReset();
    sshCall.mockReset();
    link = new AbortController();
    proxy.isConnected = true;
    warn.mockClear();
    peer = createFaultPeer();
    scope = createScope({ label: 'host-service-restart-test' });
    stateModel = new HostStateModel();
    let generation = 0;
    entry = createHostService({
      scope,
      host: hostRef('remote', 'ssh-1'),
      stateModel,
      ssh: {
        manager: { getProxy: () => proxy } as unknown as SshConnectionManager,
        control: {
          readIntent: async () => true,
          writeIntent: async () => {},
          establish,
          reset: () => {},
          probe: async () => {},
        },
      },
      nextGeneration: () => ++generation,
      onReady: () => {},
      logger: { warn },
    });
  });
  afterEach(async () => {
    await scope.dispose();
    stateModel.dispose();
    await peer.dispose();
    vi.useRealTimers();
  });

  const availability = () => peek(entry.service.connection.availability);
  const settle = () => vi.advanceTimersByTimeAsync(10_000);
  async function serverStops() {
    remote.running = false;
    peer.current.disconnect();
    await settle();
  }
  async function connect() {
    expect(await entry.service.connection.pin()).toMatchObject({ success: true });
    await settle();
  }

  async function updatedDaemonListens() {
    await peer.dispose();
    peer = createFaultPeer('1.2.3');
    remote.running = true;
  }

  it('reattaches after Update when the daemon boots after the launcher and six-probe budgets', async () => {
    await connect();
    const before = availability();
    expect(before.kind).toBe('ready');
    remote.slowStart = true;
    const update = entry.service.server.update().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(availability()).toMatchObject({ kind: 'preparing' });
    await updatedDaemonListens();
    await settle();

    expect(await update).toBeUndefined();
    expect(availability()).toMatchObject({ kind: 'ready' });
    expect(availability()).not.toEqual(before);
    expect(peek(entry.service.server.state)).toMatchObject({ status: 'healthy', version: '1.2.3' });
    expect(remote.starts).toBe(1);
    expect(remote.installs).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not finish Update on a handshake from the old version', async () => {
    await connect();
    // The launcher succeeds, but the old peer is still answering at the shared socket.
    const update = entry.service.server.update().catch((error: unknown) => error);
    await settle();
    expect(availability()).toMatchObject({ kind: 'preparing' });
    await updatedDaemonListens();
    await settle();
    expect(await update).toBeUndefined();
    expect(peek(entry.service.server.state)).toMatchObject({ status: 'healthy', version: '1.2.3' });
    expect(availability().kind).toBe('ready');
    expect(remote.starts).toBe(1);
  });

  it('stops recovery, logs the last error once and allows Retry if Update never becomes ready', async () => {
    await connect();
    remote.slowStart = true;
    const update = entry.service.server.update().catch((error: unknown) => error);
    const refresh = entry.service.server.refresh(); // Machines queues this while Update is running.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(await update).toMatchObject({
      name: 'WorkspaceServerDaemonError',
      message: expect.stringMatching(/connect ENOENT.*last probe: open failed/),
    });
    remote.channelFailure = true;
    await refresh;
    expect(peek(entry.service.server.state)).toMatchObject({ status: 'stopped' });
    expect(availability()).toMatchObject({ kind: 'unavailable', recovery: 'manual' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('recovery stopped'),
      expect.objectContaining({
        host: hostRef('remote', 'ssh-1'),
        error: expect.stringContaining('(SSH) Channel open failure: open failed'),
      })
    );
    await updatedDaemonListens();
    await connect(); // Settings → Retry pins the same machine.
    expect(availability().kind).toBe('ready');
    expect(remote.starts).toBe(1);
  });

  it.each([1, 126, 127])('fails exit %i immediately without probing', async (exit) => {
    await connect();
    remote.exit = exit;
    const before = remote.dials;
    const error = entry.service.server.start().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(remote.dials).toBe(before);
    expect(await error).toMatchObject({ name: 'WorkspaceServerDaemonError' });
    expect(peek(entry.service.server.state)?.error?.code).toBe('daemon-operation-failed');
  });

  it.each(['transport', 'host-key', 'authentication', 'configuration'] as const)(
    'hands SSH %s loss back to the supervisor during Update',
    async (kind) => {
      await connect();
      remote.slowStart = true;
      const update = observePromise(entry.service.server.update());
      await vi.advanceTimersByTimeAsync(7_000);
      establish.mockRejectedValue(new SshConnectionFailure(kind, 'SSH unavailable'));
      proxy.isConnected = false;
      link.abort(new Error('SSH lost'));
      entry.sshDisconnected();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(update.outcome).toBe('rejected');
      expect(availability()).toMatchObject({
        recovery: kind === 'transport' ? 'waiting' : 'blocked',
      });
      expect(warn).not.toHaveBeenCalledWith('Workspace server recovery stopped', expect.anything());
      await updatedDaemonListens();
      establish.mockReset();
      proxy.isConnected = true;
      link = new AbortController();
      if (kind !== 'transport')
        expect(await entry.service.connection.pin()).toMatchObject({ success: true });
      await settle();
      expect(availability().kind).toBe('ready');
      expect(remote.starts).toBe(1);
    }
  );

  it('cancels the readiness wait silently on Disconnect', async () => {
    await connect();
    remote.slowStart = true;
    const update = observePromise(entry.service.server.update());
    await vi.advanceTimersByTimeAsync(7_000);
    await entry.service.connection.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(update.outcome).toBe('rejected');
    expect(availability().kind).toBe('suspended');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['install', true],
    ['install', false],
    ['readiness', true],
    ['readiness', false],
  ] as const)(
    'reconnects after Disconnect during Update %s (server running: %s)',
    async (phase, running) => {
      await connect();
      remote.installDelay = phase === 'install' ? 30_000 : 0;
      remote.slowStart = true;
      const update = observePromise(entry.service.server.update());
      await vi.advanceTimersByTimeAsync(7_000);
      expect(peek(entry.service.server.state)).toMatchObject({
        status: 'booting',
        detail: phase === 'install' ? 'Updating workspace server' : 'Restarting workspace server',
      });
      const queuedStop = observePromise(entry.service.server.stop());
      await entry.service.connection.disconnect();
      expect(availability().kind).toBe('suspended');
      await vi.advanceTimersByTimeAsync(0);
      expect(update.outcome).toBe('rejected');
      expect(queuedStop.outcome).toBe('rejected');

      // Disconnect before the installer switches current leaves the previous version installed.
      const installed = phase === 'install' ? '1.0.0' : '1.2.3';
      if (phase === 'readiness') await updatedDaemonListens();
      remote.running = running;
      remote.slowStart = false;
      const starts = remote.starts;
      await connect();
      expect(availability()).toMatchObject({ kind: 'ready', generation: 2 });
      expect(peek(entry.service.server.state)).toMatchObject({
        status: 'healthy',
        version: installed,
      });
      expect(remote.starts - starts).toBe(running ? 0 : 1);
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it.each(['start', 'probe', 'stop'] as const)(
    'hands back Update if %s reports SSH loss before the physical close notification',
    async (phase) => {
      await connect();
      const error = new SshConnectionFailure(
        'transport',
        phase === 'probe'
          ? 'SSH connection closed while opening streamlocal channel'
          : 'SSH connection closed while running command'
      );
      sshCall.mockImplementation((call) => {
        if (call !== phase) return;
        establish.mockRejectedValue(error);
        throw error;
      });
      const update = observePromise(entry.service.server.update());
      await vi.advanceTimersByTimeAsync(0);
      expect(proxy.isConnected).toBe(true);
      expect(link.signal.aborted).toBe(false);
      expect(update.outcome).toBe('rejected');
      expect(warn).not.toHaveBeenCalledWith('Workspace server recovery stopped', expect.anything());
      expect(availability()).toMatchObject({ recovery: 'waiting' });

      await vi.advanceTimersByTimeAsync(15);
      proxy.isConnected = false;
      link.abort(error);
      entry.sshDisconnected();
      await updatedDaemonListens();
      sshCall.mockReset();
      establish.mockReset();
      proxy.isConnected = true;
      link = new AbortController();
      await settle();
      expect(availability()).toMatchObject({ kind: 'ready', generation: 2 });
      expect(peek(entry.service.server.state)).toMatchObject({
        status: 'healthy',
        version: '1.2.3',
      });
    }
  );

  it('starts the installed version even when the channel points to a newer version', async () => {
    await connect();
    await entry.service.server.stop();
    await entry.service.server.refresh();
    expect(peek(entry.service.server.state)?.latestVersion).toBe('1.2.3');
    const start = observePromise(entry.service.server.start());
    await settle();
    expect(start.outcome).toBe('fulfilled');
    expect(availability().kind).toBe('ready');
    expect(peek(entry.service.server.state)).toMatchObject({ status: 'healthy', version: '1.0.0' });
    expect(remote.installs).toBe(0);
  });

  it('starts a server that stopped, verifying it again instead of trusting a cached target', async () => {
    await connect();
    expect(availability().kind).toBe('ready');

    await serverStops();

    expect(remote.starts).toBe(1);
    expect(remote.installs).toBe(0);
    expect(availability().kind).toBe('ready');
  });

  it('counts automatic starts only, even after a Retry while ready', async () => {
    await connect();
    await connect(); // Retry while the machine is ready: nothing to start.

    for (let stop = 1; stop <= 3; stop += 1) {
      await serverStops();
      expect(availability().kind).toBe('ready');
    }
    await serverStops();
    expect(remote.starts).toBe(3);
    expect(availability()).toMatchObject({ kind: 'unavailable', recovery: 'manual' });

    // An explicit Retry starts it and is not refused by the exhausted bound.
    await connect();
    expect(remote.starts).toBe(4);
    expect(availability().kind).toBe('ready');
  });

  it('charges only one automatic start for a daemon that takes 30 seconds to listen', async () => {
    await connect();
    remote.slowStart = true;
    await serverStops();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(remote.starts).toBe(1);
    remote.running = true;
    await settle();
    expect(availability().kind).toBe('ready');
    expect(peek(entry.service.server.state)).toMatchObject({ status: 'healthy', version: '1.0.0' });

    // The slow start spent one of the three credits, leaving two for subsequent outages.
    remote.slowStart = false;
    for (let i = 0; i < 2; i++) {
      await serverStops();
      expect(availability().kind).toBe('ready');
    }
    await serverStops();
    expect(remote.starts).toBe(3);
    expect(availability()).toMatchObject({ recovery: 'manual' });
  });

  it('waits for the updated version after losing SSH during launch and reconnecting mid-boot', async () => {
    await connect();
    remote.slowStart = true;
    const update = observePromise(entry.service.server.update());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(remote.starts).toBe(1);
    const lost = new SshConnectionFailure(
      'transport',
      'SSH connection closed while running command'
    );
    establish.mockRejectedValue(lost);
    proxy.isConnected = false;
    link.abort(lost);
    entry.sshDisconnected();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(update.outcome).toBe('rejected');

    establish.mockReset();
    proxy.isConnected = true;
    link = new AbortController();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(remote.starts).toBe(2); // SSH lost the first start's result; recovery launched once.
    // A stray handshake from the old version must not finish the automatic wait.
    remote.running = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(availability().kind).not.toBe('ready');
    await updatedDaemonListens();
    await settle();
    expect(availability()).toMatchObject({ kind: 'ready', generation: 2 });
    expect(peek(entry.service.server.state)).toMatchObject({ status: 'healthy', version: '1.2.3' });
    expect(remote.starts).toBe(2);
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('not starting it automatically'),
      expect.anything()
    );
  });

  it('allows three full preparation deadlines for spawned children that exit before listening, then Retry', async () => {
    await connect();
    remote.slowStart = true; // A crashed child yields the same launcher exit as a slow boot.
    await serverStops();
    await vi.advanceTimersByTimeAsync(100_000);
    for (const starts of [1, 2, 3]) {
      expect(remote.starts).toBe(starts);
      expect(availability()).not.toMatchObject({ recovery: 'manual' });
      await vi.advanceTimersByTimeAsync(starts === 3 ? 20_000 : 120_000);
    }
    expect(remote.starts).toBe(3);
    expect(availability()).toMatchObject({ kind: 'unavailable', recovery: 'manual' });
    remote.slowStart = false;
    await connect();
    expect(remote.starts).toBe(4);
    expect(availability().kind).toBe('ready');
  });

  it('Start from the machine page gives automatic recovery its full bound again', async () => {
    await connect();
    for (let stop = 1; stop <= 4; stop += 1) await serverStops();
    expect(availability()).toMatchObject({ kind: 'unavailable', recovery: 'manual' });

    await entry.service.server.start();
    await settle();
    expect(availability().kind).toBe('ready');
    const started = remote.starts;

    for (let stop = 1; stop <= 3; stop += 1) {
      await serverStops();
      expect(availability().kind).toBe('ready');
    }
    expect(remote.starts).toBe(started + 3);
  });
});
