import { deferred, type Deferred } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFaultPeer, createSupervisorDriver } from './testing/connection-supervisor-fixture';
import { WorkspaceServerProvisionError } from './workspace-server/provision/provisioner';

type Gate = 'ssh.establish' | 'prepare' | 'open' | 'ssh.probe' | 'retry delay';

/**
 * An explicit Connect or Retry must lead to an attempt whatever `recover()` is awaiting when it
 * arrives (#3582 review). Each await is held open by a gate; the action lands while it is held.
 */
describe('Host supervisor explicit actions during recovery', () => {
  const target = { kind: 'ssh' as const, sshConnectionId: 'acceptance-host', socketPath: '/s' };
  let peer: ReturnType<typeof createFaultPeer>;
  let driver: ReturnType<typeof createSupervisorDriver>;
  let running: boolean;
  let sshUp: boolean;
  let gates: Partial<Record<Gate, Deferred<void>>>;
  let prepareFailure: Error | undefined;
  const calls: { explicit: boolean }[] = [];

  // A gate holds the next await of its kind once.
  const hold = async (gate: Gate) => {
    const held = gates[gate];
    delete gates[gate];
    if (held) await held.promise;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    peer = createFaultPeer();
    running = true;
    sshUp = true;
    gates = {};
    prepareFailure = undefined;
    calls.length = 0;
    driver = createSupervisorDriver(peer, {
      ssh: {
        connected: () => sshUp,
        establish: async () => {
          await hold('ssh.establish');
          sshUp = true;
        },
        reset: () => {
          sshUp = false;
        },
        probe: () => hold('ssh.probe'),
      },
      runtime: {
        prepare: async (_signal, options) => {
          calls.push({ explicit: options?.explicit === true });
          await hold('prepare');
          const failure = prepareFailure;
          prepareFailure = undefined;
          if (failure) throw failure;
          running = true;
          return target;
        },
        open: async () => {
          await hold('open');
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

  const tooOften = () =>
    new WorkspaceServerProvisionError('daemon-start-failed', 'stopped too often', {
      manualRecovery: true,
    });

  it('an explicit Retry right after the start bound is hit is not dropped', async () => {
    await driver.connect();
    // The reviewer's repro: the second attempt reaches the bound, then probes SSH slowly.
    prepareFailure = tooOften();
    running = false;
    peer.current.disconnect();
    await vi.advanceTimersByTimeAsync(100);
    const probe = deferred<void>();
    gates['ssh.probe'] = probe;
    await vi.advanceTimersByTimeAsync(500);
    expect(calls.at(-1)).toEqual({ explicit: false });

    await driver.managed.pin();
    probe.resolve();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(driver.state.kind).toBe('ready');
    expect(calls.at(-1)).toEqual({ explicit: true });
  });

  it.each<Gate>(['ssh.establish', 'prepare', 'open', 'ssh.probe', 'retry delay'])(
    'an explicit Retry while recovery awaits %s leads to an attempt of its own',
    async (gate) => {
      await driver.connect();
      calls.length = 0;
      const held = gate === 'retry delay' ? undefined : deferred<void>();
      if (held && gate !== 'retry delay') gates[gate] = held;
      // A failure that would stop automatic recovery if nobody asked again.
      if (gate === 'ssh.establish') {
        sshUp = false;
        driver.supervisor.sshDisconnected();
      } else {
        running = false;
        if (gate === 'prepare') prepareFailure = tooOften();
        peer.current.disconnect();
      }
      await vi.advanceTimersByTimeAsync(gate === 'retry delay' ? 100 : 600);

      await driver.managed.pin();
      if (gate === 'ssh.establish') held?.reject(new Error('connection refused'));
      else held?.resolve();
      // Less than the first retry delay: the explicit attempt must not wait for backoff.
      await vi.advanceTimersByTimeAsync(gate === 'ssh.establish' ? 1 : 50);
      if (gate === 'ssh.establish') {
        // The cached target is still valid after an SSH failure: no prepare is needed.
        expect(driver.state.kind).toBe('ready');
        return;
      }
      await vi.advanceTimersByTimeAsync(5_000);

      expect(driver.state.kind).toBe('ready');
      expect(calls.some((call) => call.explicit)).toBe(true);
    }
  );

  it('Retry while ready does not exempt a later automatic start', async () => {
    await driver.connect();
    await driver.managed.pin();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(driver.state.kind).toBe('ready');
    calls.length = 0;

    running = false;
    peer.current.disconnect();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(calls).toEqual([{ explicit: false }]);
    expect(driver.state.kind).toBe('ready');
  });

  it('an explicit Connect provisions again instead of reopening the cached target', async () => {
    await driver.connect();
    await driver.disconnect();
    // The server stopped while the machine was disconnected; the cached target is now dead.
    running = false;
    calls.length = 0;
    const opens = peer.opens;

    await driver.managed.pin();
    await vi.advanceTimersByTimeAsync(5_000);

    // The Connect's own attempt verified the daemon first, so its start is the explicit one.
    expect(calls[0]).toEqual({ explicit: true });
    expect(peer.opens).toBe(opens + 1);
    expect(driver.state.kind).toBe('ready');
  });
});
