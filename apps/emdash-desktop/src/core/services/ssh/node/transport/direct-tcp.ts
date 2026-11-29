import dns, { type LookupAddress } from 'node:dns';
import net from 'node:net';

/**
 * Delay before starting the next address while earlier attempts are still pending (RFC 8305
 * section 5 "Connection Attempt Delay"; Node uses the same 250 ms as its per-attempt timeout).
 */
export const CONNECTION_ATTEMPT_DELAY_MS = 250;

export type DirectTcpFamily = 0 | 4 | 6;

type LookupAll = (
  hostname: string,
  options: { all: true; family: DirectTcpFamily; hints: number },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
) => void;

export interface DirectTcpOptions {
  host: string;
  port: number;
  /** 4 or 6 restricts the lookup like OpenSSH `AddressFamily inet|inet6`; 0 allows both. */
  family?: DirectTcpFamily;
  localAddress?: string;
  localPort?: number;
  attemptDelayMs?: number;
  debug?: (message: string) => void;
  lookup?: LookupAll;
  createConnection?: (options: net.TcpNetConnectOpts) => net.Socket;
  now?: () => number;
}

export interface DirectTcpConnection {
  /** Resolves with the first connected socket; every other attempt has been destroyed. */
  readonly socket: Promise<net.Socket>;
  /** What every address attempt has done so far, for a timeout report. */
  describe(): string;
  /** Destroys every pending attempt. The socket promise rejects unless it already settled. */
  cancel(reason?: Error): void;
}

type Attempt = {
  address: string;
  family: 4 | 6;
  startedAt: number;
  /** Absent when creating the socket threw (for example an invalid local address). */
  socket?: net.Socket;
  failure?: NodeJS.ErrnoException;
};

export class DirectTcpConnectError extends Error {
  readonly name = 'DirectTcpConnectError';
  constructor(
    message: string,
    readonly code?: string,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}

const ERROR_TEXT: Record<string, string> = {
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  EADDRNOTAVAIL: 'address not available',
  ETIMEDOUT: 'timed out',
};

/**
 * Opens the TCP connection for a direct (non-proxied) SSH connection.
 *
 * Node's built-in `autoSelectFamily` aborts each address after 250 ms, so on a link whose round
 * trip exceeds that, only the last address gets a full attempt; if it fails fast (no IPv6 route,
 * refused), the connect fails although the first address would have answered. This follows RFC
 * 8305 instead: addresses are interleaved by family and each new attempt starts 250 ms after the
 * previous one (or as soon as it fails), but earlier attempts keep running. The first to connect
 * wins, so a slow working path still connects and a blackholed family still falls back promptly.
 * There is no per-attempt timeout; callers bound the whole connect with their own deadline.
 * With a fixed `localPort`, attempts run one at a time, since they cannot share the port.
 */
export function connectDirectTcp(options: DirectTcpOptions): DirectTcpConnection {
  const {
    host,
    port,
    family = 0,
    localAddress,
    localPort,
    attemptDelayMs = CONNECTION_ATTEMPT_DELAY_MS,
    debug,
    lookup = dns.lookup as unknown as LookupAll,
    createConnection = net.createConnection,
    now = Date.now,
  } = options;
  const startedAt = now();
  const attempts: Attempt[] = [];
  let addresses: Array<{ address: string; family: 4 | 6 }> | undefined;
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let resolveSocket!: (socket: net.Socket) => void;
  let rejectSocket!: (error: Error) => void;
  const socket = new Promise<net.Socket>((resolve, reject) => {
    resolveSocket = resolve;
    rejectSocket = reject;
  });

  const finish = (winner: net.Socket | undefined, error?: Error) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    for (const { socket: attemptSocket } of attempts) {
      if (!attemptSocket) continue;
      attemptSocket.removeAllListeners('connect');
      if (attemptSocket === winner) {
        attemptSocket.removeAllListeners('error');
      } else {
        // Keep a listener: a late error from a destroyed attempt must not become uncaught.
        attemptSocket.on('error', () => {});
        attemptSocket.destroy();
      }
    }
    if (winner) resolveSocket(winner);
    else rejectSocket(error ?? new DirectTcpConnectError(failureMessage()));
  };

  const pending = () => attempts.filter((attempt) => !attempt.failure).length;

  const startNext = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (settled || !addresses) return;
    if (next >= addresses.length) {
      if (pending() === 0) finish(undefined, new DirectTcpConnectError(failureMessage()));
      return;
    }
    const target = addresses[next++]!;
    debug?.(`Client: Trying ${target.address} on port ${port} ...`);
    const attempt: Attempt = { ...target, startedAt: now() };
    attempts.push(attempt);
    let attemptSocket: net.Socket;
    try {
      attemptSocket = createConnection({
        host: target.address,
        port,
        family: target.family,
        localAddress,
        localPort,
      });
    } catch (error) {
      // This can run in the lookup callback, where a throw would be uncaught.
      attempt.failure = error as NodeJS.ErrnoException;
      startNext();
      return;
    }
    attempt.socket = attemptSocket;
    attemptSocket.once('connect', () => {
      debug?.(`Client: Connected to ${target.address} after ${now() - attempt.startedAt} ms`);
      finish(attemptSocket);
    });
    attemptSocket.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      attempt.failure = error;
      attemptSocket.destroy();
      debug?.(`Client: ${target.address} failed: ${describeErrno(error)}`);
      // RFC 8305: a failed attempt starts the next one at once instead of waiting out the delay.
      startNext();
    });
    // Concurrent sockets cannot share a fixed local port (EADDRINUSE), so with one the attempts
    // run one after another: the next starts only when the current one fails.
    if (next < addresses.length && !localPort) timer = setTimeout(startNext, attemptDelayMs);
  };

  const failureMessage = (): string => `connect to ${host} port ${port} failed: ${describe()}`;

  function describe(): string {
    if (!addresses) return `still resolving ${host} after ${formatSeconds(now() - startedAt)}`;
    const at = now();
    const parts = attempts.map((attempt) => {
      const label = `IPv${attempt.family} ${attempt.address}`;
      return attempt.failure
        ? `${label} ${describeErrno(attempt.failure)}`
        : `${label} no response after ${formatSeconds(at - attempt.startedAt)}`;
    });
    for (const target of addresses.slice(next)) {
      parts.push(`IPv${target.family} ${target.address} not tried`);
    }
    return parts.join('; ');
  }

  const literal = net.isIP(host);
  if (literal) {
    addresses = [{ address: host, family: literal as 4 | 6 }];
    startNext();
  } else {
    // Same lookup Node's net.connect uses: every address, in resolver order.
    const hints = process.platform !== 'win32' && family === 0 ? dns.ADDRCONFIG : 0;
    const onLookup = (error: NodeJS.ErrnoException | null, results: LookupAddress[]) => {
      if (settled) return;
      if (error) {
        const code = error.code ?? 'lookup failed';
        finish(
          undefined,
          new DirectTcpConnectError(`Could not resolve ${host} (${code})`, error.code, {
            cause: error,
          })
        );
        return;
      }
      addresses = interleaveFamilies(results);
      if (addresses.length === 0) {
        const wanted = family === 0 ? '' : ` IPv${family}`;
        finish(undefined, new DirectTcpConnectError(`${host} has no${wanted} addresses`));
        return;
      }
      debug?.(
        `Client: ${host} resolved to ${addresses.map((target) => target.address).join(', ')}`
      );
      startNext();
    };
    try {
      lookup(host, { all: true, family, hints }, onLookup);
    } catch (error) {
      onLookup(error as NodeJS.ErrnoException, []);
    }
  }

  return {
    socket,
    describe,
    cancel(reason) {
      finish(undefined, reason ?? new DirectTcpConnectError(`connect to ${host} cancelled`));
    },
  };
}

/**
 * Alternate families starting with the resolver's first family, as Node and RFC 8305 do. Like
 * Node, each address is tried once: a resolver can repeat one, and a repeat would push every later
 * address back by another attempt delay.
 */
export function interleaveFamilies(
  results: readonly LookupAddress[]
): Array<{ address: string; family: 4 | 6 }> {
  const valid = results.filter(
    (result): result is LookupAddress & { family: 4 | 6 } =>
      (result.family === 4 || result.family === 6) && net.isIP(result.address) === result.family
  );
  const first = valid[0]?.family;
  const unique = (wanted: (family: 4 | 6) => boolean) => {
    const seen = new Set<string>();
    return valid.filter((result) => {
      if (!wanted(result.family) || seen.has(result.address)) return false;
      seen.add(result.address);
      return true;
    });
  };
  const primary = unique((family) => family === first);
  const secondary = unique((family) => family !== first);
  const ordered: Array<{ address: string; family: 4 | 6 }> = [];
  for (let index = 0; index < Math.max(primary.length, secondary.length); index++) {
    const a = primary[index];
    const b = secondary[index];
    if (a) ordered.push({ address: a.address, family: a.family });
    if (b) ordered.push({ address: b.address, family: b.family });
  }
  return ordered;
}

export function describeErrno(error: NodeJS.ErrnoException): string {
  const text = error.code ? ERROR_TEXT[error.code] : undefined;
  if (text) return `${text} (${error.code})`;
  return error.code ?? (error.message || error.name);
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}
