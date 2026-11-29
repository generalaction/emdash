import { spawn, type ChildProcess } from 'node:child_process';
import type { LookupAddress } from 'node:dns';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connectDirectTcp } from './direct-tcp';

/**
 * Real kernel sockets. A listener's handshake cannot be slowed by delaying `accept()`; the kernel
 * completes it first. Instead the listener runs in a stopped child process with a full accept
 * queue, so Linux drops the client's SYN and the handshake only completes on the SYN retransmit
 * about a second later, after the child is resumed: a slow but working path. 127.0.0.2 on the
 * same port has no listener, so it refuses at once, like an IPv6 address with no route.
 */
describe.runIf(process.platform === 'linux')('connectDirectTcp over real sockets', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function slowListener(): Promise<{ port: number; resumeAfter(ms: number): void }> {
    const child: ChildProcess = spawn(
      process.execPath,
      [
        '-e',
        `const s = require('net').createServer(() => {});
         s.listen({ host: '127.0.0.1', port: 0, backlog: 1 }, () => console.log(s.address().port));`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    cleanups.push(() => child.kill('SIGKILL'));
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.stdout!.once('data', (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
    });
    child.kill('SIGSTOP');
    // Fill the accept queue (backlog 1 holds two) until a connect no longer completes.
    for (let filled = 0; filled < 8; filled++) {
      const filler = net.connect({ host: '127.0.0.1', port });
      filler.on('error', () => {});
      cleanups.push(() => filler.destroy());
      const connected = await new Promise<boolean>((resolve) => {
        filler.once('connect', () => resolve(true));
        setTimeout(() => resolve(false), 200);
      });
      if (!connected) break;
    }
    return {
      port,
      resumeAfter(ms) {
        const timer = setTimeout(() => child.kill('SIGCONT'), ms);
        cleanups.push(() => clearTimeout(timer));
      },
    };
  }

  const twoAddresses = (
    _host: string,
    _options: unknown,
    callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
  ) =>
    callback(null, [
      { address: '127.0.0.1', family: 4 },
      { address: '127.0.0.2', family: 4 },
    ]);

  it('reproduces the failure with Node defaults', async () => {
    // Control for the test below; skipped if this Node does not auto-select by default.
    if (!net.getDefaultAutoSelectFamily()) return;
    const listener = await slowListener();
    listener.resumeAfter(300);
    const started = Date.now();
    const error = await new Promise<Error & { errors?: Error[] }>((resolve, reject) => {
      const socket = net.connect({
        host: 'slow.example.test',
        port: listener.port,
        lookup: twoAddresses as unknown as net.LookupFunction,
      });
      cleanups.push(() => socket.destroy());
      socket.once('connect', () => reject(new Error('unexpectedly connected')));
      socket.once('error', resolve);
    });
    expect(error.name).toBe('AggregateError');
    expect(error.message).toBe('');
    expect(error.errors?.map((inner) => (inner as NodeJS.ErrnoException).code)).toEqual([
      'ETIMEDOUT',
      'ECONNREFUSED',
    ]);
    expect(Date.now() - started).toBeLessThan(800);
  });

  it('connects to a slow address while a later address refuses', async () => {
    const listener = await slowListener();
    listener.resumeAfter(300);
    const started = Date.now();
    const connection = connectDirectTcp({
      host: 'slow.example.test',
      port: listener.port,
      lookup: twoAddresses,
    });
    const socket = await connection.socket;
    cleanups.push(() => socket.destroy());
    expect(socket.remoteAddress).toBe('127.0.0.1');
    // The handshake needed the SYN retransmit, far beyond Node's 250 ms per-attempt default.
    expect(Date.now() - started).toBeGreaterThan(700);
  }, 10_000);

  it('falls back promptly when the first address never answers', async () => {
    const listener = await slowListener();
    const fast = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => fast.listen({ host: '127.0.0.2', port: 0 }, resolve));
    cleanups.push(() => fast.close());
    const fastPort = (fast.address() as net.AddressInfo).port;
    // Same port on both addresses: the stopped listener's port is blackholed on 127.0.0.1, and
    // 127.0.0.2 listens on another port, so give each attempt its own port through the factory.
    const started = Date.now();
    const connection = connectDirectTcp({
      host: 'blackholed.example.test',
      port: listener.port,
      lookup: twoAddresses,
      createConnection: (options) =>
        net.createConnection({
          ...options,
          port: options.host === '127.0.0.2' ? fastPort : options.port,
        }),
    });
    const socket = await connection.socket;
    cleanups.push(() => socket.destroy());
    expect(socket.remoteAddress).toBe('127.0.0.2');
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(240);
    expect(elapsed).toBeLessThan(700);
  });
});
