import type { LookupAddress } from 'node:dns';
import { EventEmitter } from 'node:events';
import type net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  connectDirectTcp,
  DirectTcpConnectError,
  interleaveFamilies,
  type DirectTcpOptions,
} from './direct-tcp';

class FakeSocket extends EventEmitter {
  destroyed = false;
  constructor(readonly options: net.TcpNetConnectOpts) {
    super();
  }
  destroy() {
    this.destroyed = true;
    return this;
  }
  connect() {
    this.emit('connect');
  }
  fail(code: string) {
    this.emit('error', Object.assign(new Error(`connect ${code}`), { code }));
  }
}

function harness(results: LookupAddress[], overrides: Partial<DirectTcpOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const lookups: Array<{ host: string; family: number }> = [];
  const debug: string[] = [];
  const connection = connectDirectTcp({
    host: 'dual.example.test',
    port: 22,
    lookup: (host, options, callback) => {
      lookups.push({ host, family: options.family });
      queueMicrotask(() => callback(null, results));
    },
    createConnection: (options) => {
      const socket = new FakeSocket(options);
      sockets.push(socket);
      return socket as unknown as net.Socket;
    },
    debug: (line) => debug.push(line),
    ...overrides,
  });
  void connection.socket.catch(() => {});
  return { connection, sockets, lookups, debug };
}

const V4 = { address: '192.0.2.10', family: 4 } as const;
const V4B = { address: '192.0.2.11', family: 4 } as const;
const V6 = { address: '2001:db8::10', family: 6 } as const;

describe('connectDirectTcp', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a slow first address alive when a later address fails fast', async () => {
    // The #3467 case: IPv4 needs 600 ms, IPv6 has no route. Node's default gives up on IPv4 at
    // 250 ms and then fails with an empty AggregateError.
    const { connection, sockets } = harness([V4, V6]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets.map((socket) => socket.options.host)).toEqual([V4.address]);

    await vi.advanceTimersByTimeAsync(250);
    expect(sockets.map((socket) => socket.options.host)).toEqual([V4.address, V6.address]);
    sockets[1]!.fail('ENETUNREACH');
    expect(sockets[0]!.destroyed).toBe(false);

    await vi.advanceTimersByTimeAsync(350);
    sockets[0]!.connect();
    await expect(connection.socket).resolves.toBe(sockets[0]);
    expect(sockets[0]!.destroyed).toBe(false);
    expect(sockets[0]!.listenerCount('connect')).toBe(0);
    expect(sockets[0]!.listenerCount('error')).toBe(0);
  });

  it('falls back to the other family 250 ms after a blackholed first address', async () => {
    const { connection, sockets } = harness([V4, V6]);
    await vi.advanceTimersByTimeAsync(249);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);

    sockets[1]!.connect();
    await expect(connection.socket).resolves.toBe(sockets[1]);
    expect(sockets[0]!.destroyed).toBe(true);
    // A late error from the abandoned attempt must not become an uncaught 'error' event.
    expect(() => sockets[0]!.fail('ECONNRESET')).not.toThrow();
  });

  it('starts the next address as soon as the current one fails', async () => {
    const { connection, sockets } = harness([V4, V6]);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.fail('ECONNREFUSED');
    expect(sockets).toHaveLength(2);
    sockets[1]!.connect();
    await expect(connection.socket).resolves.toBe(sockets[1]);
  });

  it('reports every address and how it failed when all of them fail', async () => {
    const { connection, sockets } = harness([V4, V6]);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.fail('ECONNREFUSED');
    sockets[1]!.fail('ENETUNREACH');

    const error = await connection.socket.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DirectTcpConnectError);
    expect((error as Error).message).toBe(
      'connect to dual.example.test port 22 failed: IPv4 192.0.2.10 connection refused ' +
        '(ECONNREFUSED); IPv6 2001:db8::10 network unreachable (ENETUNREACH)'
    );
  });

  it('waits for pending attempts after the last address has started', async () => {
    const { connection, sockets } = harness([V4, V6]);
    await vi.advanceTimersByTimeAsync(250);
    sockets[1]!.fail('ENETUNREACH');
    await vi.advanceTimersByTimeAsync(10_000);
    let settled = false;
    void connection.socket.then(
      () => (settled = true),
      () => (settled = true)
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(connection.describe()).toBe(
      'IPv4 192.0.2.10 no response after 10.3 s; IPv6 2001:db8::10 network unreachable (ENETUNREACH)'
    );
  });

  it('describes addresses that were never tried', async () => {
    const { connection } = harness([V4, V6, V4B]);
    await vi.advanceTimersByTimeAsync(100);
    expect(connection.describe()).toBe(
      'IPv4 192.0.2.10 no response after 0.1 s; IPv6 2001:db8::10 not tried; ' +
        'IPv4 192.0.2.11 not tried'
    );
  });

  it('describes a lookup that has not finished', () => {
    const connection = connectDirectTcp({
      host: 'slow-dns.example.test',
      port: 22,
      lookup: () => {},
    });
    void connection.socket.catch(() => {});
    vi.advanceTimersByTime(1_500);
    expect(connection.describe()).toBe('still resolving slow-dns.example.test after 1.5 s');
    connection.cancel();
  });

  it('cancels every pending attempt', async () => {
    const { connection, sockets } = harness([V4, V6]);
    await vi.advanceTimersByTimeAsync(250);
    connection.cancel(new Error('timed out'));
    await expect(connection.socket).rejects.toThrow('timed out');
    expect(sockets.every((socket) => socket.destroyed)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sockets).toHaveLength(2);
  });

  it('connects an IP literal without a lookup', async () => {
    const lookup = vi.fn();
    const { connection, sockets } = harness([], { host: '2001:db8::5', lookup });
    expect(lookup).not.toHaveBeenCalled();
    expect(sockets[0]!.options).toMatchObject({ host: '2001:db8::5', port: 22, family: 6 });
    sockets[0]!.connect();
    await expect(connection.socket).resolves.toBe(sockets[0]);
  });

  it('restricts the lookup to the requested family and passes local binding through', async () => {
    const { sockets, lookups } = harness([V6], {
      family: 6,
      localAddress: '2001:db8::99',
      localPort: 40_000,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(lookups).toEqual([{ host: 'dual.example.test', family: 6 }]);
    expect(sockets[0]!.options).toEqual({
      host: V6.address,
      port: 22,
      family: 6,
      localAddress: '2001:db8::99',
      localPort: 40_000,
    });
  });

  it('treats a socket that cannot be created as a failed attempt', async () => {
    const created: string[] = [];
    const connection = connectDirectTcp({
      host: 'dual.example.test',
      port: 22,
      localAddress: '192.0.2.99',
      lookup: (_host, _options, callback) => queueMicrotask(() => callback(null, [V6, V4])),
      createConnection: (options) => {
        created.push(options.host!);
        if (options.family === 6) {
          throw Object.assign(new Error('bad local address'), { code: 'ERR_INVALID_IP_ADDRESS' });
        }
        return new FakeSocket(options) as unknown as net.Socket;
      },
    });
    void connection.socket.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(created).toEqual([V6.address, V4.address]);
    expect(connection.describe()).toBe(
      'IPv6 2001:db8::10 ERR_INVALID_IP_ADDRESS; IPv4 192.0.2.10 no response after 0.0 s'
    );
    connection.cancel();
  });

  it('tries a repeated DNS result once, so the next address is not delayed', async () => {
    // [A1, A1, A2] with A1 blackholed: without deduplication A2 would start at 500 ms.
    const { connection, sockets } = harness([V4, V4, V4B]);
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets.map((socket) => socket.options.host)).toEqual([V4.address, V4B.address]);
    sockets[1]!.connect();
    await expect(connection.socket).resolves.toBe(sockets[1]);
    expect(connection.describe()).not.toContain('not tried');
  });

  it('runs attempts one after another when the local port is fixed', async () => {
    // Concurrent sockets bound to one local port would fail with EADDRINUSE.
    const { connection, sockets } = harness([V4, V6], { localPort: 40_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(1);
    expect(connection.describe()).toBe(
      'IPv4 192.0.2.10 no response after 10.0 s; IPv6 2001:db8::10 not tried'
    );
    sockets[0]!.fail('ETIMEDOUT');
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.options).toMatchObject({ host: V6.address, localPort: 40_000 });
    sockets[1]!.connect();
    await expect(connection.socket).resolves.toBe(sockets[1]);
  });

  it('passes a scoped IPv6 literal through without a lookup', async () => {
    const lookup = vi.fn();
    const { connection, sockets } = harness([], { host: 'fe80::1%eth0', lookup });
    expect(lookup).not.toHaveBeenCalled();
    expect(sockets[0]!.options).toMatchObject({ host: 'fe80::1%eth0', port: 22, family: 6 });
    sockets[0]!.connect();
    await expect(connection.socket).resolves.toBe(sockets[0]);
  });

  it('keeps scoped IPv6 results from the resolver', async () => {
    const { sockets } = harness([{ address: 'fe80::1%eth0', family: 6 }, V4]);
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets.map((socket) => socket.options)).toEqual([
      expect.objectContaining({ host: 'fe80::1%eth0', family: 6 }),
      expect.objectContaining({ host: V4.address, family: 4 }),
    ]);
  });

  it('reports a lookup failure with its code', async () => {
    const connection = connectDirectTcp({
      host: 'missing.example.test',
      port: 22,
      lookup: (_host, _options, callback) =>
        callback(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), []),
    });
    await expect(connection.socket).rejects.toThrow(
      'Could not resolve missing.example.test (ENOTFOUND)'
    );
  });

  it('reports a name without addresses of the requested family', async () => {
    const connection = connectDirectTcp({
      host: 'v4only.example.test',
      port: 22,
      family: 6,
      lookup: (_host, _options, callback) => callback(null, []),
    });
    await expect(connection.socket).rejects.toThrow('v4only.example.test has no IPv6 addresses');
  });

  it('logs each attempt to the ssh2 debug callback', async () => {
    const { sockets, debug } = harness([V4, V6]);
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(debug).toEqual([
      'Client: dual.example.test resolved to 192.0.2.10, 2001:db8::10',
      'Client: Trying 192.0.2.10 on port 22 ...',
      'Client: Connected to 192.0.2.10 after 0 ms',
    ]);
  });
});

describe('interleaveFamilies', () => {
  it('alternates families starting with the first resolved family', () => {
    expect(interleaveFamilies([V4, V4B, V6]).map((entry) => entry.address)).toEqual([
      V4.address,
      V6.address,
      V4B.address,
    ]);
    expect(interleaveFamilies([V6, V4, V4B]).map((entry) => entry.address)).toEqual([
      V6.address,
      V4.address,
      V4B.address,
    ]);
  });

  it('keeps the first of each repeated address per family', () => {
    expect(interleaveFamilies([V4, V6, V4, V4B, V6]).map((entry) => entry.address)).toEqual([
      V4.address,
      V6.address,
      V4B.address,
    ]);
  });

  it('drops entries whose family does not match the address', () => {
    expect(interleaveFamilies([{ address: '192.0.2.1', family: 6 }, V4])).toEqual([V4]);
  });
});
