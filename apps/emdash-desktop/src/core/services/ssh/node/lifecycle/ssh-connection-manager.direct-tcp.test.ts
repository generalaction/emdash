import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import type { Client, ConnectConfig } from 'ssh2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SshConnectionEvent } from '@core/primitives/ssh/api';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import {
  DirectTcpConnectError,
  type DirectTcpConnection,
  type DirectTcpOptions,
} from '../transport/direct-tcp';
import { describeConnectError, SshConnectionManager } from './ssh-connection-manager';

class FakeClient extends EventEmitter {
  config: ConnectConfig | undefined;
  setNoDelay = vi.fn();
  connect(config: ConnectConfig) {
    this.config = config;
    return this;
  }
  end() {
    this.emit('close');
  }
  destroy() {
    this.emit('close');
  }
}

function deferredTcp(describeText = '') {
  let resolve!: (socket: Socket) => void;
  let reject!: (error: Error) => void;
  const socket = new Promise<Socket>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void socket.catch(() => {});
  const cancel = vi.fn();
  const connection: DirectTcpConnection = { socket, describe: () => describeText, cancel };
  return { connection, resolve, reject, cancel };
}

function setup(connection: DirectTcpConnection) {
  const clients: FakeClient[] = [];
  const options: DirectTcpOptions[] = [];
  const events: SshConnectionEvent[] = [];
  const manager = new SshConnectionManager({
    connectDirectTcp: (input) => {
      options.push(input);
      return connection;
    },
    createClient: () => {
      const client = new FakeClient();
      clients.push(client);
      return client as unknown as Client;
    },
    publishEvent: (event) => events.push(event),
  });
  return { manager, clients, options, events };
}

describe('SshConnectionManager direct TCP connections', () => {
  const managers: SshConnectionManager[] = [];
  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.disconnectAll();
  });

  it('opens the socket itself and hands ssh2 the connected socket', async () => {
    const tcp = deferredTcp();
    const { manager, clients, options } = setup(tcp.connection);
    managers.push(manager);
    const debug = vi.fn();
    const connecting = manager.createConnection('host', async () => ({
      config: {
        host: 'dual.example.test',
        port: 2222,
        username: 'alice',
        forceIPv6: true,
        localAddress: '2001:db8::99',
        debug,
      },
      cleanup() {},
      debugLogs: [],
    }));
    await vi.waitFor(() => expect(options).toHaveLength(1));
    expect(options[0]).toEqual({
      host: 'dual.example.test',
      port: 2222,
      family: 6,
      localAddress: '2001:db8::99',
      localPort: undefined,
      debug,
    });
    expect(clients[0]!.config).toBeUndefined();

    const socket = new Socket();
    tcp.resolve(socket);
    await vi.waitFor(() => expect(clients[0]!.config).toBeDefined());
    expect(clients[0]!.config).toMatchObject({ host: 'dual.example.test', sock: socket });
    expect(clients[0]!.setNoDelay).toHaveBeenCalledWith(true);
    clients[0]!.emit('ready');
    await expect(connecting).resolves.toBe(manager.getProxy('host'));
  });

  it.each([
    [{ timeout: 1_500 }, 1_500],
    [{}, undefined],
  ] as const)(
    'applies ssh2 socket timeout option %o to the connected socket',
    async (extra, ms) => {
      const tcp = deferredTcp();
      const { manager, clients } = setup(tcp.connection);
      managers.push(manager);
      const connecting = manager.createConnection('host', async () => ({
        config: { host: 'h.example.test', username: 'alice', ...extra },
        cleanup() {},
        debugLogs: [],
      }));
      void connecting.catch(() => {});
      const socket = new Socket();
      const setTimeoutSpy = vi.spyOn(socket, 'setTimeout');
      tcp.resolve(socket);
      await vi.waitFor(() => expect(clients[0]?.config).toBeDefined());
      if (ms === undefined) expect(setTimeoutSpy).not.toHaveBeenCalled();
      else expect(setTimeoutSpy).toHaveBeenCalledExactlyOnceWith(ms);
      expect(socket.timeout).toBe(ms);
    }
  );

  it.each([
    [{}, 0],
    [{ forceIPv4: true }, 4],
    [{ forceIPv4: true, forceIPv6: true }, 0],
  ] as const)('maps %o to address family %d', async (flags, family) => {
    const tcp = deferredTcp();
    const { manager, options } = setup(tcp.connection);
    managers.push(manager);
    void manager
      .createConnection('host', async () => ({
        config: { host: 'h.example.test', username: 'alice', ...flags },
        cleanup() {},
        debugLogs: [],
      }))
      .catch(() => {});
    await vi.waitFor(() => expect(options).toHaveLength(1));
    expect(options[0]).toMatchObject({ host: 'h.example.test', port: 22, family });
  });

  it('does not open a socket when a proxy transport supplies one', async () => {
    const tcp = deferredTcp();
    const { manager, clients, options } = setup(tcp.connection);
    managers.push(manager);
    const sock = new PassThrough();
    void manager
      .createConnection('proxy', async () => ({
        config: { host: 'h.example.test', username: 'alice', sock },
        cleanup() {},
        debugLogs: [],
      }))
      .catch(() => {});
    await vi.waitFor(() => expect(clients[0]?.config).toBeDefined());
    expect(clients[0]!.config!.sock).toBe(sock);
    expect(options).toEqual([]);
  });

  it('publishes which addresses failed and how, even when the host name mentions auth', async () => {
    const tcp = deferredTcp();
    const { manager, events } = setup(tcp.connection);
    managers.push(manager);
    const cleanup = vi.fn();
    const connecting = manager.createConnection('host', async () => ({
      config: { host: 'auth.example.test', username: 'alice' },
      cleanup,
      debugLogs: [],
    }));
    const message =
      'connect to auth.example.test port 22 failed: IPv4 192.0.2.10 connection refused ' +
      '(ECONNREFUSED); IPv6 2001:db8::10 network unreachable (ENETUNREACH)';
    tcp.reject(new DirectTcpConnectError(message));

    const error = await connecting.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SshConnectionFailure);
    expect(error).toMatchObject({ kind: 'transport', message });
    expect(events).toContainEqual({ type: 'error', connectionId: 'host', errorMessage: message });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(manager.getConnectionState('host')).toBe('disconnected');
  });

  it('times out with the TCP progress and cancels the attempts', async () => {
    const tcp = deferredTcp('IPv4 192.0.2.10 no response after 0.1 s');
    const { manager } = setup(tcp.connection);
    managers.push(manager);
    await expect(
      manager.createConnection('host', async () => ({
        config: { host: 'down.example.test', username: 'alice', readyTimeout: 100 },
        cleanup() {},
        debugLogs: [],
      }))
    ).rejects.toMatchObject({
      kind: 'timeout',
      message: 'SSH connection timed out: IPv4 192.0.2.10 no response after 0.1 s',
    });
    expect(tcp.cancel).toHaveBeenCalled();
  });

  it('cancels pending attempts on reset and destroys a socket that connects late', async () => {
    const tcp = deferredTcp();
    const { manager, clients, options } = setup(tcp.connection);
    managers.push(manager);
    const connecting = manager.createConnection('host', async () => ({
      config: { host: 'h.example.test', username: 'alice' },
      cleanup() {},
      debugLogs: [],
    }));
    void connecting.catch(() => {});
    await vi.waitFor(() => expect(options).toHaveLength(1));
    manager.resetConnection('host');
    await expect(connecting).rejects.toThrow();
    expect(tcp.cancel).toHaveBeenCalled();

    const late = new Socket();
    const destroy = vi.spyOn(late, 'destroy');
    tcp.resolve(late);
    await vi.waitFor(() => expect(destroy).toHaveBeenCalled());
    expect(clients[0]!.config).toBeUndefined();
    // The connector stripped its listeners; a late error must not become uncaught.
    expect(() => late.emit('error', new Error('ECONNRESET'))).not.toThrow();
  });

  it('destroys the connected socket once when ssh2 throws before taking it', async () => {
    // ssh2 validates the config (for example parses the private key) before it adopts `sock`,
    // so a throw there leaves the socket with the manager.
    const tcp = deferredTcp();
    const { manager, clients } = setup(tcp.connection);
    managers.push(manager);
    const connecting = manager.createConnection('host', async () => ({
      config: { host: 'h.example.test', username: 'alice' },
      cleanup() {},
      debugLogs: [],
    }));
    await vi.waitFor(() => expect(clients).toHaveLength(1));
    clients[0]!.connect = () => {
      throw new Error('Cannot parse privateKey: Unsupported key format');
    };
    const socket = new Socket();
    const destroy = vi.spyOn(socket, 'destroy');
    tcp.resolve(socket);

    await expect(connecting).rejects.toThrow('Cannot parse privateKey');
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(() => socket.emit('error', new Error('ECONNRESET'))).not.toThrow();
    await manager.dropConnection('host');
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('leaves the socket to an established connection and destroys it on teardown', async () => {
    const tcp = deferredTcp();
    const { manager, clients } = setup(tcp.connection);
    managers.push(manager);
    const connecting = manager.createConnection('host', async () => ({
      config: { host: 'h.example.test', username: 'alice' },
      cleanup() {},
      debugLogs: [],
    }));
    const socket = new Socket();
    const destroy = vi.spyOn(socket, 'destroy');
    tcp.resolve(socket);
    await vi.waitFor(() => expect(clients[0]?.config).toBeDefined());
    clients[0]!.emit('ready');
    await connecting;
    expect(destroy).not.toHaveBeenCalled();
    expect(tcp.cancel).toHaveBeenCalledTimes(0);

    manager.resetConnection('host');
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('destroys a handed-off socket when establishment is reset before ready', async () => {
    const tcp = deferredTcp();
    const { manager, clients } = setup(tcp.connection);
    managers.push(manager);
    const connecting = manager.createConnection('host', async () => ({
      config: { host: 'h.example.test', username: 'alice' },
      cleanup() {},
      debugLogs: [],
    }));
    void connecting.catch(() => {});
    const socket = new Socket();
    const destroy = vi.spyOn(socket, 'destroy');
    tcp.resolve(socket);
    await vi.waitFor(() => expect(clients[0]?.config).toBeDefined());
    manager.resetConnection('host');
    await expect(connecting).rejects.toThrow();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('turns an empty AggregateError from ssh2 into a readable error', async () => {
    const tcp = deferredTcp();
    const { manager, clients, events } = setup(tcp.connection);
    managers.push(manager);
    const connecting = manager.createConnection('host', async () => ({
      config: { host: 'h.example.test', username: 'alice' },
      cleanup() {},
      debugLogs: [],
    }));
    tcp.resolve(new Socket());
    await vi.waitFor(() => expect(clients[0]?.config).toBeDefined());
    clients[0]!.emit('error', nodeAggregateError());

    const message =
      'connect failed: 192.0.2.10 port 22 timed out (ETIMEDOUT); ' +
      '2001:db8::10 port 22 network unreachable (ENETUNREACH)';
    await expect(connecting).rejects.toMatchObject({ kind: 'timeout', message });
    expect(events).toContainEqual({ type: 'error', connectionId: 'host', errorMessage: message });
  });
});

function errno(code: string, address: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`connect ${code} ${address}:22`), { code, address, port: 22 });
}

function nodeAggregateError(): Error {
  // Shape of Node's NodeAggregateError from net.connect with autoSelectFamily.
  return Object.assign(
    new AggregateError([errno('ETIMEDOUT', '192.0.2.10'), errno('ENETUNREACH', '2001:db8::10')]),
    { code: 'ETIMEDOUT' }
  );
}

describe('describeConnectError', () => {
  it('keeps a non-empty message', () => {
    expect(describeConnectError(new Error('All configured authentication methods failed'))).toBe(
      'All configured authentication methods failed'
    );
  });

  it('lists each inner failure of an empty AggregateError', () => {
    expect(describeConnectError(nodeAggregateError())).toBe(
      'connect failed: 192.0.2.10 port 22 timed out (ETIMEDOUT); ' +
        '2001:db8::10 port 22 network unreachable (ENETUNREACH)'
    );
  });

  it('falls back to the error code, then the name', () => {
    expect(describeConnectError(Object.assign(new Error(''), { code: 'ECONNRESET' }))).toBe(
      'connect failed: connection reset (ECONNRESET)'
    );
    expect(describeConnectError(new Error(''))).toBe('Error');
  });
});
