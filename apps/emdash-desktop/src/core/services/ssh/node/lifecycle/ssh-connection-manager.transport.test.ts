import { generateKeyPairSync } from 'node:crypto';
import { createServer, Socket, type AddressInfo, type Server } from 'node:net';
import { Duplex } from 'node:stream';
import ssh2, { type Client } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDirectTcp } from '../transport/direct-tcp';
import { SshConnectionManager } from './ssh-connection-manager';

const encryptedKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  privateKeyEncoding: {
    type: 'pkcs1',
    format: 'pem',
    cipher: 'aes-128-cbc',
    passphrase: 'right passphrase',
  },
}).privateKey;

describe('SshConnectionManager transport configuration', () => {
  let manager: SshConnectionManager;
  let clients: Client[];
  let sockets: Socket[];
  let servers: Server[];

  async function silentListener(): Promise<number> {
    const server = createServer(() => {});
    servers.push(server);
    await new Promise<void>((done) => server.listen({ host: '127.0.0.1', port: 0 }, done));
    return (server.address() as AddressInfo).port;
  }

  beforeEach(() => {
    clients = [];
    sockets = [];
    servers = [];
    manager = new SshConnectionManager({
      connectDirectTcp: (options) => {
        const connection = connectDirectTcp(options);
        void connection.socket.then(
          (socket) => sockets.push(socket),
          () => {}
        );
        return connection;
      },
      createClient: () => {
        const client = new ssh2.Client();
        clients.push(client);
        return client;
      },
    });
  });

  afterEach(async () => {
    await manager.disconnectAll();
    vi.restoreAllMocks();
    for (const server of servers) server.close();
  });

  it.each([false, true])(
    'disables Nagle before ready on every physical connection (ephemeral: %s)',
    async (ephemeral) => {
      // A real listener that never speaks SSH: the socket connects, ssh2 waits for the server
      // ident, and readiness is driven below so this also rejects moving the option to `ready`.
      const port = await silentListener();
      const setNoDelay = vi.spyOn(Socket.prototype, 'setNoDelay');
      const resolve = async () => ({
        config: { host: '127.0.0.1', port, username: 'alice' },
        cleanup() {},
        debugLogs: [],
      });

      const first = manager.createConnection('host', resolve, { ephemeral });
      void first.catch(() => {});
      await vi.waitFor(() => expect(sockets).toHaveLength(1));
      await new Promise<void>((done) => setImmediate(done));

      expect(manager.isConnected('host')).toBe(false);
      expect(setNoDelay).toHaveBeenCalledExactlyOnceWith(true);
      expect(setNoDelay.mock.contexts[0]).toBe(sockets[0]);

      clients[0]!.emit('ready');
      const proxy = await first;
      await expect(manager.createConnection('host', resolve)).resolves.toBe(proxy);
      expect(setNoDelay).toHaveBeenCalledTimes(1);

      manager.resetConnection('host');
      const replacement = manager.createConnection('host', resolve, { ephemeral });
      void replacement.catch(() => {});
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      await new Promise<void>((done) => setImmediate(done));

      expect(manager.isConnected('host')).toBe(false);
      expect(clients).toHaveLength(2);
      expect(setNoDelay).toHaveBeenCalledTimes(2);
      expect(setNoDelay).toHaveBeenNthCalledWith(2, true);
      expect(setNoDelay.mock.contexts[1]).toBe(sockets[1]);
      expect(sockets[1]).not.toBe(sockets[0]);

      clients[1]!.emit('ready');
      await expect(replacement).resolves.toBe(proxy);
      expect(proxy.client).toBe(clients[1]);
    }
  );

  it.each([
    ['an unparsable private key', { privateKey: 'not a private key' }],
    ['a wrong passphrase', { privateKey: encryptedKey, passphrase: 'wrong passphrase' }],
  ])('leaves no socket open after ten attempts with %s', async (_label, auth) => {
    // ssh2 throws from connect() before adopting the socket the manager connected.
    const open = new Set<number>();
    const server = createServer((socket) => {
      const port = socket.remotePort!;
      open.add(port);
      socket.on('close', () => open.delete(port));
      socket.on('error', () => {});
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen({ host: '127.0.0.1', port: 0 }, done));
    const port = (server.address() as AddressInfo).port;

    for (let attempt = 0; attempt < 10; attempt++) {
      await expect(
        manager.createConnection(`attempt-${attempt}`, async () => ({
          config: { host: '127.0.0.1', port, username: 'alice', ...auth },
          cleanup() {},
          debugLogs: [],
        }))
      ).rejects.toThrow('Cannot parse privateKey');
    }

    expect(sockets).toHaveLength(10);
    expect(sockets.every((socket) => socket.destroyed)).toBe(true);
    // Only our attempts' ports count: some environments probe new listeners.
    const ours = new Set(sockets.map((socket) => socket.localPort));
    await vi.waitFor(() => expect([...open].filter((p) => ours.has(p))).toEqual([]));
  });

  it('accepts a proxy-style Duplex without a setNoDelay method', async () => {
    const connect = vi.spyOn(Socket.prototype, 'connect').mockReturnThis();
    const setNoDelay = vi.spyOn(ssh2.Client.prototype, 'setNoDelay');
    const sock = new Duplex({
      read() {},
      write(_chunk, _encoding, done) {
        done();
      },
    });
    const cleanup = vi.fn(() => {
      sock.destroy();
    });
    const connecting = manager.createConnection('proxy', async () => ({
      config: { sock, username: 'alice' },
      cleanup,
      debugLogs: [],
    }));
    void connecting.catch(() => {});
    await new Promise<void>((done) => setImmediate(done));

    expect(sock).not.toHaveProperty('setNoDelay');
    expect(connect).not.toHaveBeenCalled();
    expect(setNoDelay).toHaveBeenCalledExactlyOnceWith(true);
    expect(manager.getConnectionState('proxy')).toBe('connecting');

    clients[0]!.emit('ready');
    const proxy = await connecting;
    expect(proxy.isConnected).toBe(true);
    await manager.dropConnection('proxy');
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(sock.destroyed).toBe(true);
  });

  it('cleans up the physical transport if configuring no-delay throws', async () => {
    const port = await silentListener();
    vi.spyOn(Socket.prototype, 'setNoDelay').mockImplementation(() => {
      throw new Error('socket option failed');
    });
    const cleanup = vi.fn();

    await expect(
      manager.createConnection('failure', async () => ({
        config: { host: '127.0.0.1', port, username: 'alice' },
        cleanup,
        debugLogs: [],
      }))
    ).rejects.toThrow('socket option failed');

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(sockets[0]).toMatchObject({ destroyed: true });
    expect(manager.getConnectionState('failure')).toBe('disconnected');
  });
});
