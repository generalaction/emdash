import { spawn, type ChildProcess } from 'node:child_process';
import type { LookupAddress } from 'node:dns';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connectDirectTcp } from './direct-tcp';

/**
 * Real kernel sockets. A listener's handshake cannot be slowed by delaying `accept()`; the kernel
 * completes it first. Instead the listener runs in a stopped child process with a full accept
 * queue, so Linux drops the client's SYN and the handshake can only complete on a SYN retransmit
 * (initial RTO 1 s) after the child is resumed: a slow but working path. 127.0.0.2 on the same
 * port has no listener, so it refuses at once, like an IPv6 address with no route.
 *
 * Assertions are about order and outcome, not wall-clock windows, so they hold on slow CI
 * runners; the fake-timer tests in direct-tcp.test.ts pin the exact timing.
 */
/** Polls /proc until the process is in the stopped state (`T`). Linux only, like these tests. */
async function waitUntilStopped(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The state follows the parenthesised command name, which may itself contain spaces.
    if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('T')) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`process ${pid} did not stop`);
}

describe.runIf(process.platform === 'linux')('connectDirectTcp over real sockets', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function slowListener(): Promise<{ port: number; resume(): void }> {
    // The port comes back over IPC: stdout is not reliable here, because Nx runs tests with
    // FORCE_COLOR, which makes console.log in the child wrap the number in ANSI colour codes.
    const child: ChildProcess = spawn(
      process.execPath,
      [
        '-e',
        `const s = require('net').createServer(() => {});
         s.listen({ host: '127.0.0.1', port: 0, backlog: 1 }, () => process.send(s.address().port));`,
      ],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }
    );
    cleanups.push(() => child.kill('SIGKILL'));
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`listener exited early (code ${code})`)));
      child.once('message', (message) => resolve(Number(message)));
    });
    child.removeAllListeners('exit');
    child.disconnect();
    expect(Number.isInteger(port) && port > 0).toBe(true);
    child.kill('SIGSTOP');
    // kill() only sends the signal; fill the queue once the child is really stopped, or it may
    // still accept the fillers.
    await waitUntilStopped(child.pid!);
    // Fill the accept queue (backlog 1 holds two) until a connect no longer completes. A
    // completing connect is handled in the kernel, so the generous wait only matters when full.
    let full = false;
    for (let filled = 0; filled < 8 && !full; filled++) {
      const filler = net.connect({ host: '127.0.0.1', port });
      filler.on('error', () => {});
      cleanups.push(() => filler.destroy());
      full = !(await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 2_000);
        filler.once('connect', () => {
          clearTimeout(timer);
          resolve(true);
        });
      }));
    }
    expect(full).toBe(true);
    return { port, resume: () => child.kill('SIGCONT') };
  }

  const lookupOf =
    (...addresses: string[]) =>
    (
      _host: string,
      _options: unknown,
      callback: (error: NodeJS.ErrnoException | null, results: LookupAddress[]) => void
    ) =>
      callback(
        null,
        addresses.map((address) => ({ address, family: 4 }))
      );

  /** Records every attempt socket and the connector's debug lines, in order. */
  function recorder() {
    const sockets: net.Socket[] = [];
    const events: string[] = [];
    return {
      sockets,
      events,
      debug: (line: string) => events.push(line),
      createConnection: (options: net.TcpNetConnectOpts) => {
        const socket = net.createConnection(options);
        sockets.push(socket);
        cleanups.push(() => socket.destroy());
        return socket;
      },
    };
  }

  it('reproduces the failure with Node defaults', async () => {
    // Control for the test below; skipped if this Node does not auto-select by default.
    if (!net.getDefaultAutoSelectFamily()) return;
    const listener = await slowListener();
    const error = await new Promise<Error & { errors?: Error[] }>((resolve, reject) => {
      const socket = net.connect({
        host: 'slow.example.test',
        port: listener.port,
        lookup: lookupOf('127.0.0.1', '127.0.0.2') as unknown as net.LookupFunction,
      });
      cleanups.push(() => socket.destroy());
      socket.once('connect', () => reject(new Error('unexpectedly connected')));
      socket.once('error', resolve);
    });
    listener.resume();
    // Node gave up on the slow address after its attempt timeout, then the other one refused.
    expect(error.name).toBe('AggregateError');
    expect(error.message).toBe('');
    expect(error.errors?.map((inner) => (inner as NodeJS.ErrnoException).code)).toEqual([
      'ETIMEDOUT',
      'ECONNREFUSED',
    ]);
  }, 30_000);

  it('connects to a slow address while a later address refuses', async () => {
    const listener = await slowListener();
    const record = recorder();
    const connection = connectDirectTcp({
      host: 'slow.example.test',
      port: listener.port,
      lookup: lookupOf('127.0.0.1', '127.0.0.2'),
      debug: record.debug,
      createConnection: record.createConnection,
    });
    // Resume only after the second address has failed, so the first attempt has to outlive it.
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (record.events.some((line) => line.startsWith('Client: 127.0.0.2 failed'))) {
          clearInterval(poll);
          resolve();
        }
      }, 10);
      cleanups.push(() => clearInterval(poll));
    });
    listener.resume();

    const socket = await connection.socket;
    expect(socket).toBe(record.sockets[0]);
    expect(socket.remoteAddress).toBe('127.0.0.1');
    expect(record.events.filter((line) => !line.includes(' resolved to '))).toEqual([
      `Client: Trying 127.0.0.1 on port ${listener.port} ...`,
      `Client: Trying 127.0.0.2 on port ${listener.port} ...`,
      'Client: 127.0.0.2 failed: connection refused (ECONNREFUSED)',
      expect.stringMatching(/^Client: Connected to 127\.0\.0\.1 after \d+ ms$/),
    ]);
    expect(record.sockets[1]!.destroyed).toBe(true);
  }, 30_000);

  it('falls back to the next address while the first never answers, and drops the first', async () => {
    const listener = await slowListener();
    // Keep accepted sockets open until cleanup, so the winner is not closed under the test.
    const accepted: net.Socket[] = [];
    const fast = net.createServer((socket) => {
      socket.on('error', () => {});
      accepted.push(socket);
    });
    cleanups.push(() => accepted.forEach((socket) => socket.destroy()));
    await new Promise<void>((resolve) => fast.listen({ host: '127.0.0.2', port: 0 }, resolve));
    cleanups.push(() => fast.close());
    const fastPort = (fast.address() as net.AddressInfo).port;
    const record = recorder();
    const connection = connectDirectTcp({
      host: 'blackholed.example.test',
      port: listener.port,
      lookup: lookupOf('127.0.0.1', '127.0.0.2'),
      debug: record.debug,
      // The stopped listener blackholes 127.0.0.1; 127.0.0.2 listens on its own port.
      createConnection: (options) =>
        record.createConnection({
          ...options,
          port: options.host === '127.0.0.2' ? fastPort : options.port,
        }),
    });

    const socket = await connection.socket;
    expect(socket).toBe(record.sockets[1]);
    expect(socket.remoteAddress).toBe('127.0.0.2');
    // The first attempt was still pending, not failed, when the second won; then it was dropped.
    expect(record.events.some((line) => line.startsWith('Client: 127.0.0.1 failed'))).toBe(false);
    expect(record.sockets[0]!.destroyed).toBe(true);
  }, 30_000);
});
