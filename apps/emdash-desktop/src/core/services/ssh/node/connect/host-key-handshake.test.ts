import { once } from 'node:events';
import ssh2 from 'ssh2';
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
    authAttempts.length = 0;
  });

  /** Every authentication request any test server received. */
  const authAttempts: string[] = [];

  /** A server that holds the given host keys (Ed25519 and ECDSA) and lets anyone in. */
  async function startServer(hostKeys = [ed25519.private, ecdsa.private]): Promise<number> {
    const server = new Server({ hostKeys });
    server.on('connection', (client) => {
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
        { knownHosts, homeDir: () => HOME, env: {} }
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
});
