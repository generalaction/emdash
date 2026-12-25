import { hostRef } from '@emdash/core/primitives/host/api';
import { createScope } from '@emdash/shared/concurrency';
import { deferred } from '@emdash/shared/testing';
import { cell } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { HostAvailabilityService } from './availability';
import { createFaultPeer, createSupervisorDriver } from './testing/connection-supervisor-fixture';
import { WorkspaceServerProvisionError } from './workspace-server/provision/provisioner';

/**
 * A workspace server that stops while SSH stays up (#3582). `prepare` stands in for the
 * provisioner: it starts the server when it is not running, which is what reaching it means.
 */
describe('Host supervisor when the workspace server stops', () => {
  let peer: ReturnType<typeof createFaultPeer>;
  let driver: ReturnType<typeof createSupervisorDriver>;
  let running: boolean;
  const target = {
    kind: 'ssh' as const,
    sshConnectionId: 'acceptance-host',
    socketPath: '/workspace.sock',
  };
  let prepare: Mock<
    (signal: AbortSignal, options?: { explicit?: boolean }) => Promise<typeof target>
  >;
  /** Which prepare calls an explicit Connect or Retry caused, in order. */
  const explicitFlags = () => prepare.mock.calls.map(([, options]) => options?.explicit === true);

  beforeEach(() => {
    vi.useFakeTimers();
    peer = createFaultPeer();
    running = true;
    prepare = vi.fn(async (_signal: AbortSignal, _options?: { explicit?: boolean }) => {
      running = true;
      return target;
    });
    driver = createSupervisorDriver(peer, {
      runtime: {
        prepare: (signal, options) => prepare(signal, options),
        open: async () => {
          if (!running) throw new Error('open failed: no such socket');
          return await peer.openTransport();
        },
        cancel() {},
      },
    });
  });
  afterEach(async () => {
    await driver.dispose();
    await peer.dispose();
    vi.useRealTimers();
  });

  function serverStops(): void {
    running = false;
    peer.current.disconnect();
  }

  it('prepares again after the server stops, so the server is started', async () => {
    await driver.connect();
    expect(prepare).toHaveBeenCalledTimes(1);

    serverStops();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(driver.state.kind).toBe('ready');
    // Only the initial Connect was explicit: the recovery's start counts as automatic.
    expect(explicitFlags()).toEqual([true, false]);
  });

  it('Retry prepares again when the cached target no longer opens', async () => {
    await driver.connect();
    prepare.mockRejectedValueOnce(new Error('transient provisioning failure'));
    serverStops();
    await vi.advanceTimersByTimeAsync(0);
    expect(driver.state.kind).not.toBe('ready');

    await driver.managed.pin();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(prepare.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(driver.state.kind).toBe('ready');
  });

  it('stops automatic recovery on a manual-recovery failure until an explicit retry', async () => {
    await driver.connect();
    prepare.mockRejectedValueOnce(
      new WorkspaceServerProvisionError('daemon-start-failed', 'stopped too often', {
        manualRecovery: true,
      })
    );
    serverStops();
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(driver.state).toMatchObject({
      kind: 'unavailable',
      recovery: 'manual',
      issue: { reason: 'daemon-start-failed' },
    });

    await driver.managed.pin();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(prepare).toHaveBeenCalledTimes(3);
    expect(driver.state.kind).toBe('ready');
  });

  it('automatic recovery does not start a server the user stopped', async () => {
    await driver.connect();
    // What a successful Stop operation leaves behind.
    driver.supervisor.pauseRuntime();
    running = false;
    const opens = peer.opens;

    driver.supervisor.revalidate('timer');
    driver.supervisor.revalidate('online');
    driver.supervisor.sshDisconnected();
    await driver.managed.restore();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(prepare).toHaveBeenCalledTimes(1);
    expect(peer.opens).toBe(opens);
    expect(explicitFlags()).toEqual([true]);
    expect(driver.state).toMatchObject({ kind: 'unavailable', recovery: 'manual' });
  });

  // The machine page's Connect calls `pin()` directly; a project's "Retry now" reaches it through
  // the availability service. Automatic recovery never calls `pin()`.
  it.each(['Connect', 'Retry now'] as const)(
    '%s starts a server the user stopped',
    async (action) => {
      await driver.connect();
      driver.supervisor.pauseRuntime();
      running = false;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(prepare).toHaveBeenCalledTimes(1);

      if (action === 'Connect') await driver.managed.pin();
      else {
        const scope = createScope({ label: 'availability-test' });
        const availability = new HostAvailabilityService({
          scope,
          local: {} as never,
          remote: () => ({
            connection: driver.managed,
            waitUntilReady: async () => ({ success: false, error: {} as never }),
          }),
          remoteState: () => cell(driver.state),
          remoteLease() {},
          wakeRemote() {},
          revalidateRemote() {},
        });
        availability.requestReady(hostRef('remote', 'acceptance-host'), 'retry');
        await scope.dispose();
      }
      await vi.advanceTimersByTimeAsync(5_000);

      expect(prepare).toHaveBeenCalledTimes(2);
      expect(running).toBe(true);
      expect(explicitFlags()).toEqual([true, true]);
      expect(driver.state.kind).toBe('ready');
    }
  );

  it('Connect during a health check of a stopped server still starts it', async () => {
    let probe: ReturnType<typeof deferred<void>> | undefined;
    await driver.dispose();
    driver = createSupervisorDriver(peer, {
      healthIntervalMs: 15_000,
      ssh: {
        connected: () => true,
        establish: async () => {},
        reset() {},
        probe: () => (probe ??= deferred<void>()).promise,
      },
      runtime: {
        prepare: (signal, options) => prepare(signal, options),
        open: async () => {
          if (!running) throw new Error('open failed: no such socket');
          return await peer.openTransport();
        },
        cancel() {},
      },
    });
    await driver.connect();
    driver.supervisor.pauseRuntime();
    running = false;

    // The periodic health check of the paused Host is in flight: its SSH probe has not answered.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(probe).toBeDefined();
    await driver.managed.pin();
    probe?.resolve();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(prepare).toHaveBeenCalledTimes(2);
    expect(explicitFlags()).toEqual([true, true]);
    expect(running).toBe(true);
    expect(driver.state.kind).toBe('ready');
  });
});
