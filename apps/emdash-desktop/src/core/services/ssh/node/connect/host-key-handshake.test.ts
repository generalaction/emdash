import { once } from 'node:events';
import {
  connect as connectTcp,
  createServer,
  type AddressInfo,
  type Server as TcpServer,
} from 'node:net';
import ssh2, { type Connection } from 'ssh2';
import { afterEach, describe, expect, it } from 'vitest';
import { SshConnectionManager } from '../lifecycle/ssh-connection-manager';
import { defaultKnownHostsFiles, knownHostsName, type KnownHostsStore } from './known-hosts';
import { resolveSshConnectConfig } from './resolve-ssh-connect-config';

const { Server, utils } = ssh2;

// Real handshakes against an in-process SSH server. Which key a server presents depends on
// the algorithm order the client offers, so only a handshake shows whether a recorded host
// is still recognized.

/**
 * ssh2 drops a leading zero byte from an Ed25519 public key it generates, so about one
 * pair in 256 is one it cannot read back. Draw again, a few times at most.
 */
function generateEd25519(): ReturnType<typeof utils.generateKeyPairSync> {
  let failure: Error | undefined;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const pair = utils.generateKeyPairSync('ed25519');
    const parsed = utils.parseKey(pair.private);
    if (!(parsed instanceof Error)) return pair;
    failure = parsed;
  }
  throw new Error(`ssh2 cannot read back the Ed25519 keys it generates: ${failure?.message}`);
}

const HOME = '/home/test';
const KNOWN_HOSTS = defaultKnownHostsFiles(HOME, {}).user[0]!;
const ed25519 = generateEd25519();
const ecdsa = utils.generateKeyPairSync('ecdsa', { bits: 256 });

function memoryKnownHosts(content = ''): KnownHostsStore & { content(): string } {
  const files = new Map<string, string>(content ? [[KNOWN_HOSTS, content]] : []);
  return {
    content: () => files.get(KNOWN_HOSTS) ?? '',
    read: async (path) => files.get(path) ?? null,
    append: async (path, line) => {
      files.set(path, (files.get(path) ?? '') + line);
    },
  };
}

describe('host key verification over a real handshake', () => {
  const servers: InstanceType<typeof Server>[] = [];
  const manager = new SshConnectionManager();

  afterEach(async () => {
    await manager.disconnectAll();
    for (const server of servers.splice(0)) server.close();
    for (const proxy of proxies.splice(0)) proxy.close();
    authAttempts.length = 0;
    serverConnections.length = 0;
  });

  /** Every authentication request any test server received. */
  const authAttempts: string[] = [];
  /** Server side of every accepted connection, newest last. */
  const serverConnections: Connection[] = [];
  const proxies: TcpServer[] = [];

  /** A server that holds the given host keys (Ed25519 and ECDSA) and lets anyone in. */
  async function startServer(hostKeys = [ed25519.private, ecdsa.private]): Promise<number> {
    const server = new Server({ hostKeys });
    server.on('connection', (client) => {
      serverConnections.push(client);
      client.on('authentication', (context) => {
        authAttempts.push(context.method);
        context.accept();
      });
      client.on('error', () => {});
    });
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
    return address.port;
  }

  function connect(id: string, port: number, knownHosts: KnownHostsStore) {
    return manager.createConnection(id, () =>
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: {
            id: '',
            name: 'Test host',
            host: '127.0.0.1',
            port,
            username: 'alice',
            authType: 'password',
            password: 'secret',
          },
        },
        {
          knownHosts,
          homeDir: () => HOME,
          env: {},
          // No OpenSSH client: the default known_hosts files apply.
          resolveSshConfig: async () => {
            throw Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' });
          },
        }
      )
    );
  }

  it('asks a recorded host for the key type on file rather than refusing another type', async () => {
    const port = await startServer();
    // Recorded years ago by a client that preferred ECDSA. ssh2 asks for Ed25519 first, and
    // this server has such a key too; presenting it would look like a different host key.
    const knownHosts = memoryKnownHosts(`${knownHostsName('127.0.0.1', port)} ${ecdsa.public}\n`);

    await expect(connect('ssh-1', port, knownHosts)).resolves.toBeDefined();
    expect(knownHosts.content().trim().split('\n')).toHaveLength(1);
  });

  it('refuses a server whose key changed and says how to recover', async () => {
    const port = await startServer();
    const previous = utils.generateKeyPairSync('ecdsa', { bits: 256 });
    const knownHosts = memoryKnownHosts(
      `${knownHostsName('127.0.0.1', port)} ${previous.public}\n`
    );

    await expect(connect('ssh-1', port, knownHosts)).rejects.toMatchObject({
      name: 'SshConnectionFailure',
      kind: 'host-key',
      message: expect.stringMatching(
        new RegExp(
          `^SSH host key for 127\\.0\\.0\\.1:${port} has changed: .* ssh-keygen -f .+ -R .+$`
        )
      ),
    });
    expect(knownHosts.content()).toContain(previous.public);
    // ssh2 checks the key during key exchange, so nothing reached the server's auth handler.
    expect(authAttempts).toEqual([]);
  });

  it('records a first-seen host and recognizes it on the next connection', async () => {
    const port = await startServer();
    const knownHosts = memoryKnownHosts();

    await expect(connect('ssh-1', port, knownHosts)).resolves.toBeDefined();
    // The verifier starts the append during key exchange; the memory store applies it at once.
    expect(knownHosts.content()).toBe(`${knownHostsName('127.0.0.1', port)} ${ed25519.public}\n`);

    await expect(connect('ssh-2', port, knownHosts)).resolves.toBeDefined();
    expect(knownHosts.content().trim().split('\n')).toHaveLength(1);
  });

  it('refuses a server offering only a key type not on file, before any authentication', async () => {
    // Saved by its Ed25519 key; an impersonator holding only an ECDSA key must not be
    // trusted as a first sighting, nor receive the password.
    const port = await startServer([ecdsa.private]);
    const saved = `${knownHostsName('127.0.0.1', port)} ${ed25519.public}\n`;
    const knownHosts = memoryKnownHosts(saved);

    await expect(connect('ssh-1', port, knownHosts)).rejects.toMatchObject({
      name: 'SshConnectionFailure',
      kind: 'host-key',
      message: expect.stringContaining(`only records ssh-ed25519`),
    });
    expect(authAttempts).toEqual([]);
    expect(knownHosts.content()).toBe(saved);
  });

  it('refuses a revoked host key before any authentication', async () => {
    const port = await startServer([ed25519.private]);
    const knownHosts = memoryKnownHosts(`@revoked * ${ed25519.public}\n`);

    await expect(connect('ssh-1', port, knownHosts)).rejects.toMatchObject({
      kind: 'host-key',
      message: expect.stringContaining('is revoked by'),
    });
    expect(authAttempts).toEqual([]);
  });

  /**
   * A man in the middle: relays to `port`, but swaps the server's Ed25519 public key in the
   * key exchange reply for `impostor`, a key it presents without holding its private half.
   * The client's host key verifier sees the impostor; the signature check after it fails.
   */
  async function startKeySwappingProxy(
    port: number,
    impostor: string
  ): Promise<{
    port: number;
    swapped: () => boolean;
  }> {
    const blob = (publicKey: string) => {
      const parsed = utils.parseKey(publicKey);
      if (parsed instanceof Error) throw parsed;
      return Buffer.from(parsed.getPublicSSH());
    };
    const real = blob(ed25519.public);
    const fake = blob(impostor);
    let swapped = false;
    const proxy = createServer((downstream) => {
      const upstream = connectTcp(port, '127.0.0.1');
      downstream.pipe(upstream);
      upstream.on('data', (chunk: Buffer) => {
        const at = swapped ? -1 : chunk.indexOf(real);
        if (at !== -1) {
          fake.copy(chunk, at);
          swapped = true;
        }
        downstream.write(chunk);
      });
      upstream.on('error', () => downstream.destroy());
      downstream.on('error', () => upstream.destroy());
      upstream.on('close', () => downstream.destroy());
    });
    proxies.push(proxy);
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    return { port: (proxy.address() as AddressInfo).port, swapped: () => swapped };
  }

  it('records nothing when the key exchange fails after the verifier accepted a key', async () => {
    const port = await startServer([ed25519.private]);
    const impostor = generateEd25519();
    const proxy = await startKeySwappingProxy(port, impostor.public);
    const knownHosts = memoryKnownHosts();

    await expect(connect('ssh-1', proxy.port, knownHosts)).rejects.toThrow(/signature/i);
    expect(proxy.swapped()).toBe(true);
    expect(knownHosts.content()).toBe('');
    expect(authAttempts).toEqual([]);
  });

  it('refuses a server that presents another key when re-keying, and records only once', async () => {
    const port = await startServer([ed25519.private]);
    const knownHosts = memoryKnownHosts();
    await expect(connect('ssh-1', port, knownHosts)).resolves.toBeDefined();
    const recorded = `${knownHostsName('127.0.0.1', port)} ${ed25519.public}\n`;
    expect(knownHosts.content()).toBe(recorded);

    // Re-keying with the same key passes and records nothing more.
    const server = serverConnections.at(-1)!;
    await new Promise<void>((resolve) => server.rekey(resolve));
    expect(manager.getConnectionState('ssh-1')).toBe('connected');
    expect(knownHosts.content()).toBe(recorded);

    // Now the server swaps its host key (ssh2 shares the key table with the connection).
    const failed = new Promise<unknown>((resolve) =>
      manager.on('connection-event', (event: { type: string; error?: unknown }) => {
        if (event.type === 'error') resolve(event.error);
      })
    );
    const hostKeys = (server as unknown as { _protocol: { _hostKeys: Record<string, unknown> } })
      ._protocol._hostKeys;
    hostKeys['ssh-ed25519'] = utils.parseKey(generateEd25519().private);
    server.rekey();
    await expect(failed).resolves.toMatchObject({
      kind: 'host-key',
      message: expect.stringContaining('changed during the connection'),
    });
    expect(knownHosts.content()).toBe(recorded);
  });
});
