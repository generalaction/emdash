import { hostRef } from '@emdash/core/primitives/host/api';
import { PROTOCOL_VERSION } from '@emdash/core/workspace-server';
import { createScope } from '@emdash/shared/concurrency';
import { peek } from '@emdash/wire/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshConnectionManager } from '@core/primitives/ssh/api/node/ssh-connection-manager';
import { createHostService, type HostServiceEntry } from './host-service';
import { HostStateModel } from './state-model';
import { createFaultPeer } from './testing/connection-supervisor-fixture';
import { CONTROL_READ_FRAME } from './workspace-server/provision/installer';

const remote = { running: true, starts: 0, installs: 0 };
let peer: ReturnType<typeof createFaultPeer>;

// The SSH stream-local channel to the daemon socket: open while the fake daemon runs.
vi.mock('./workspace-server/connect/ssh-streamlocal-transport', () => ({
  openSshWorkspaceServerTransport: async () => {
    if (!remote.running) throw new Error('open failed: connect failed');
    return await peer.openTransport();
  },
}));

const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 });
const framed = (output: string) =>
  ok(`${CONTROL_READ_FRAME} begin\n${output}\n${CONTROL_READ_FRAME} end 0\n`);

/** The remote side of the control plane: probe, layout, manifest, launcher and installer. */
const proxy = {
  isConnected: true,
  exec: vi.fn(async (command: { command: string; args: string[] }) => {
    if (command.args[1]?.includes('uname -s')) return framed('Linux\n');
    if (command.args[1]?.includes('"$HOME"')) return framed('/home/dev');
    if (command.args[1]?.includes('command -v curl'))
      return framed(
        JSON.stringify({ artifactVersion: '1.2.3', protocolVersion: PROTOCOL_VERSION })
      );
    if (command.args[1]?.includes('trap cleanup')) {
      remote.installs += 1;
      return ok('');
    }
    if (command.args[1]?.includes('readlink')) return framed('versions/1.2.3\n');
    if (command.command.endsWith('bin/emdash-workspace-server')) {
      if (command.args[0] === 'start') {
        remote.starts += 1;
        remote.running = true;
      } else if (command.args[0] === 'stop') remote.running = false;
      return ok('');
    }
    // The manifest read.
    return framed(JSON.stringify({ version: '1.2.3', protocolVersion: PROTOCOL_VERSION }));
  }),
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

  beforeEach(() => {
    vi.useFakeTimers();
    Object.assign(remote, { running: true, starts: 0, installs: 0 });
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
          establish: async () => proxy as never,
          reset: () => {},
          probe: async () => {},
        },
      },
      nextGeneration: () => ++generation,
      onReady: () => {},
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
