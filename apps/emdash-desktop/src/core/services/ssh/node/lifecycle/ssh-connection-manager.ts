import { EventEmitter } from 'node:events';
import type net from 'node:net';
import { waitWithSignal } from '@emdash/shared/scheduling';
import ssh2, { type Client } from 'ssh2';
import type { ConnectionState, SshConnectionEvent, SshHealthState } from '@core/primitives/ssh/api';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import type {
  SshConnectionManager as SshConnectionManagerContract,
  SshConnectionManagerEvent,
} from '@core/primitives/ssh/api/node/ssh-connection-manager';
import type { SshConnectResult } from '../connect/resolve-ssh-connect-config';
import {
  connectDirectTcp,
  DirectTcpConnectError,
  describeErrno,
  type DirectTcpConnection,
  type DirectTcpFamily,
  type DirectTcpOptions,
} from '../transport/direct-tcp';
import { SshClientProxy } from './ssh-client-proxy';

export class SshAuthError extends SshConnectionFailure {
  readonly name = 'SshAuthError';
  constructor(message: string) {
    super('authentication', message);
  }
}
export class SshTimeoutError extends SshConnectionFailure {
  readonly name = 'SshTimeoutError';
  constructor(message: string) {
    super('timeout', message);
  }
}
export class SshConnectionError extends SshConnectionFailure {
  readonly name = 'SshConnectionError';
  constructor(message: string) {
    super('transport', message);
  }
}

export interface SshConnectionManagerDeps {
  createClient?: () => Client;
  /** Opens the TCP socket for connections without a proxy transport. */
  connectDirectTcp?: (options: DirectTcpOptions) => DirectTcpConnection;
  publishEvent?: (event: SshConnectionEvent) => void;
  log?: {
    info(message: string, metadata?: Record<string, unknown>): void;
    warn(message: string, metadata?: Record<string, unknown>): void;
    error(message: string, metadata?: Record<string, unknown>): void;
  };
}
type PhysicalConnection = {
  proxy: SshClientProxy;
  generation: number;
  ephemeral: boolean;
  established: boolean;
  client?: Client;
  pending?: Promise<SshClientProxy>;
  controller?: AbortController;
  cleanup?: () => void;
};

/** Physical SSH adapter. Host supervisors alone own reconnect policy and intent. */
export class SshConnectionManager extends EventEmitter implements SshConnectionManagerContract {
  private readonly connections = new Map<string, PhysicalConnection>();

  constructor(private readonly deps: SshConnectionManagerDeps = {}) {
    super();
  }

  async createConnection(
    id: string,
    resolve: () => Promise<SshConnectResult>,
    options: { ephemeral?: boolean; signal?: AbortSignal } = {}
  ): Promise<SshClientProxy> {
    if (options.signal?.aborted) throw options.signal.reason;
    let entry = this.connections.get(id);
    if (!entry) {
      entry = {
        proxy: new SshClientProxy(id),
        generation: 0,
        ephemeral: !!options.ephemeral,
        established: false,
      };
      this.connections.set(id, entry);
    }
    if (entry.proxy.isConnected) return entry.proxy;
    if (entry.pending) return entry.pending;
    const physical = entry;
    const generation = ++physical.generation;
    const controller = new AbortController();
    physical.controller = controller;
    const abort = () => {
      if (this.isCurrent(id, physical, generation)) this.resetConnection(id);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    this.publish(
      id,
      { type: 'connecting', connectionId: id },
      { type: 'connecting', connectionId: id }
    );
    const pending = this.establish(id, physical, generation, resolve, controller.signal);
    physical.pending = pending;
    try {
      return await pending;
    } finally {
      options.signal?.removeEventListener('abort', abort);
      if (physical.pending === pending) physical.pending = undefined;
    }
  }

  getProxy(id: string): SshClientProxy | undefined {
    return this.connections.get(id)?.proxy;
  }
  isConnected(id: string): boolean {
    return this.getProxy(id)?.isConnected ?? false;
  }
  getConnectionIds(): string[] {
    return [...this.connections].filter(([, entry]) => !entry.ephemeral).map(([id]) => id);
  }
  getConnectionState(id: string): ConnectionState {
    const entry = this.connections.get(id);
    if (entry?.proxy.isConnected) return 'connected';
    return entry?.pending ? 'connecting' : 'disconnected';
  }
  getAllConnectionStates(): Record<string, ConnectionState> {
    return Object.fromEntries(
      this.getConnectionIds().map((id) => [id, this.getConnectionState(id)])
    );
  }
  getAllHealthStates(): Record<string, SshHealthState> {
    return {};
  }

  /** Retire a physical generation immediately while preserving its logical proxy. */
  resetConnection(id: string): void {
    const entry = this.connections.get(id);
    if (!entry) return;
    const wasConnected = entry.proxy.isConnected;
    entry.generation += 1;
    const controller = entry.controller;
    const client = entry.client;
    entry.controller = undefined;
    entry.client = undefined;
    entry.pending = undefined;
    entry.proxy.invalidate();
    controller?.abort(new SshConnectionError('SSH connection closed before ready'));
    client?.destroy();
    entry.cleanup?.();
    entry.cleanup = undefined;
    if (wasConnected)
      this.publish(
        id,
        { type: 'disconnected', connectionId: id },
        { type: 'disconnected', connectionId: id }
      );
  }

  async dropConnection(id: string): Promise<void> {
    this.resetConnection(id);
    this.connections.delete(id);
  }
  async disconnectAll(): Promise<void> {
    for (const id of this.connections.keys()) await this.dropConnection(id);
  }

  private async establish(
    id: string,
    entry: PhysicalConnection,
    generation: number,
    resolve: () => Promise<SshConnectResult>,
    signal: AbortSignal
  ): Promise<SshClientProxy> {
    const resolving = Promise.resolve().then(resolve);
    let resolved: SshConnectResult;
    try {
      resolved = await waitWithSignal(resolving, signal);
    } catch (error) {
      if (signal.aborted)
        void resolving.then(
          (late) => late.cleanup(),
          () => {}
        );
      throw error;
    }
    if (!this.isCurrent(id, entry, generation) || signal.aborted) {
      resolved.cleanup();
      throw new SshConnectionError('SSH connection was disconnected before connecting');
    }
    const client = this.deps.createClient?.() ?? new ssh2.Client();
    entry.client = client;
    let cleaned = false;
    // A socket the manager opened for a direct connection belongs to this generation, like a
    // proxy transport: every teardown path destroys it here, whether or not ssh2 took it over
    // (connect() can throw before ssh2 does, for example on an unparsable key).
    let directSocket: net.Socket | undefined;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (entry.cleanup === cleanup) entry.cleanup = undefined;
      if (directSocket) destroySocket(directSocket);
      resolved.cleanup();
    };
    entry.cleanup = cleanup;
    return new Promise<SshClientProxy>((resolveReady, reject) => {
      let ready = false;
      let settled = false;
      let tcp: DirectTcpConnection | undefined;
      const current = () => this.isCurrent(id, entry, generation) && !signal.aborted;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        tcp?.cancel();
        tcp = undefined;
        if (error) reject(error);
        else resolveReady(entry.proxy);
      };
      const lose = (error: Error) => {
        if (!current()) {
          cleanup();
          finish(error);
          return;
        }
        const wasReady = ready && entry.proxy.isConnected && entry.proxy.client === client;
        if (entry.client === client) entry.client = undefined;
        if (wasReady) entry.proxy.invalidate();
        cleanup();
        finish(error);
        if (wasReady)
          this.publish(
            id,
            { type: 'disconnected', connectionId: id },
            { type: 'disconnected', connectionId: id }
          );
      };
      const abort = () => {
        cleanup();
        finish(
          signal.reason instanceof Error
            ? signal.reason
            : new SshConnectionError('SSH establishment cancelled')
        );
      };
      const timeoutMs =
        resolved.config.readyTimeout && resolved.config.readyTimeout > 0
          ? resolved.config.readyTimeout
          : 20_000;
      const timer = setTimeout(() => {
        // While TCP is still connecting, say which addresses were tried and how each fared.
        const detail = tcp ? `: ${tcp.describe()}` : '';
        lose(new SshTimeoutError(`SSH connection timed out${detail}`));
        client.destroy();
      }, timeoutMs);
      timer.unref?.();
      signal.addEventListener('abort', abort, { once: true });
      client.on('ready', () => {
        if (!current() || settled) {
          if (!ready) {
            cleanup();
            client.end();
            finish(new SshConnectionError('SSH connection closed before ready'));
          }
          return;
        }
        ready = true;
        const type = entry.established ? 'reconnected' : 'connected';
        entry.established = true;
        entry.proxy.update(client);
        finish();
        this.publish(
          id,
          { type, connectionId: id, proxy: entry.proxy },
          { type, connectionId: id }
        );
      });
      const fail = (error: Error) => {
        // ssh2 reports a refused host key only as "Host denied"; the verifier knows why.
        const rejection = resolved.hostKeyRejection?.();
        const failure = rejection
          ? new SshConnectionFailure('host-key', rejection.message, { cause: error })
          : classifyError(error);
        const wasCurrent = current();
        lose(failure);
        if (wasCurrent)
          this.publish(
            id,
            { type: 'error', connectionId: id, error: failure },
            { type: 'error', connectionId: id, errorMessage: failure.message }
          );
        client.destroy();
      };
      // ssh2 asks the host key verifier before it checks the server's signature; only a
      // completed handshake proves the server holds the key, so first-seen keys wait for it.
      client.on('handshake', () => resolved.onHandshake?.());
      client.on('error', fail);
      client.on('close', () => lose(new SshConnectionError('SSH connection closed before ready')));
      const start = (config: SshConnectResult['config']) => {
        try {
          client.connect(config);
          // ssh2 assigns its socket during connect; disable Nagle before handshake traffic.
          // For proxy streams without setNoDelay, ssh2 safely leaves the transport unchanged.
          client.setNoDelay(true);
        } catch (error) {
          lose(error instanceof Error ? error : new Error(String(error)));
          client.destroy();
        }
      };
      const { config } = resolved;
      if (config.sock) {
        start(config);
        return;
      }
      // Direct connection: open the socket here rather than letting ssh2 call net.connect with
      // the host name, whose default address selection aborts each address after 250 ms.
      const connection = (this.deps.connectDirectTcp ?? connectDirectTcp)({
        host: config.host ?? 'localhost',
        port: config.port ?? 22,
        family: addressFamilyOf(config),
        localAddress: config.localAddress,
        localPort: config.localPort,
        debug: config.debug,
      });
      tcp = connection;
      connection.socket
        .then(
          (sock) => {
            if (settled || cleaned || tcp !== connection) {
              destroySocket(sock);
              return;
            }
            tcp = undefined;
            directSocket = sock;
            // ssh2 sees a connected net.Socket and starts the handshake on it directly. It skips
            // its own socket setup for a supplied socket, so apply what its connect path would.
            sock.setMaxListeners(0);
            if (typeof config.timeout === 'number') sock.setTimeout(config.timeout);
            start({ ...config, sock });
          },
          (error: unknown) => {
            if (settled || tcp !== connection) return;
            tcp = undefined;
            fail(error instanceof Error ? error : new Error(String(error)));
          }
        )
        .catch((error: unknown) => {
          lose(error instanceof Error ? error : new Error(String(error)));
        });
    });
  }

  private isCurrent(id: string, entry: PhysicalConnection, generation: number): boolean {
    return this.connections.get(id) === entry && entry.generation === generation;
  }
  private publish(
    id: string,
    event: SshConnectionManagerEvent,
    published: SshConnectionEvent
  ): void {
    if (this.connections.get(id)?.ephemeral) return;
    this.emit('connection-event', event);
    this.deps.publishEvent?.(published);
  }
}

/**
 * Destroys a socket the connector handed over. The connector strips its listeners, and ssh2 may
 * never have adopted the socket, so keep a no-op `error` listener (as direct-tcp.ts does for losing
 * attempts): a late error must not become an uncaught exception in the main process.
 */
function destroySocket(socket: net.Socket): void {
  if (socket.destroyed) return;
  socket.on('error', () => {});
  socket.destroy();
}

/** ssh2's own forceIPv4/forceIPv6 semantics: exactly one of them restricts the family. */
function addressFamilyOf(config: SshConnectResult['config']): DirectTcpFamily {
  if (config.forceIPv4 && !config.forceIPv6) return 4;
  if (config.forceIPv6 && !config.forceIPv4) return 6;
  return 0;
}

function classifyError(error: Error): SshConnectionFailure {
  if (error instanceof SshConnectionFailure) return error;
  // The message names the host, so keyword matching below could misread it (e.g. `auth.example`).
  if (error instanceof DirectTcpConnectError) return new SshConnectionError(error.message);
  // ssh2 reports a server's DISCONNECT with the server's own text and its numeric reason as
  // `code`. Label it as the server's, without control characters, and never let it pass for
  // a local host-key refusal, whose message tells the user what to run.
  const remote = typeof (error as { code?: unknown }).code === 'number';
  const text = remote
    ? `The server closed the connection: ${describeConnectError(error).replace(/[\p{Cc}]+/gu, ' ')}`
    : describeConnectError(error);
  const message = text.toLowerCase();
  if (
    !remote &&
    (message.includes('host key') ||
      message.includes('host fingerprint') ||
      message.includes('host denied'))
  ) {
    return new SshConnectionFailure('host-key', text, { cause: error });
  }
  if (
    message.includes('authentication') ||
    message.includes('auth') ||
    message.includes('permission denied')
  )
    return new SshAuthError(text);
  if (message.includes('timeout') || message.includes('timed out'))
    return new SshTimeoutError(text);
  return new SshConnectionError(text);
}

/**
 * Error text a user can act on. Node reports a failed multi-address connect as an
 * AggregateError with an empty message; list each address's failure instead.
 */
export function describeConnectError(error: Error): string {
  if (error.message) return error.message;
  const errors = (error as { errors?: unknown }).errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const parts = errors.map((inner: unknown) => {
      if (!(inner instanceof Error)) return String(inner);
      const errno = inner as NodeJS.ErrnoException & { address?: string; port?: number };
      const target = errno.address
        ? `${errno.address}${errno.port ? ` port ${errno.port}` : ''} `
        : '';
      return `${target}${describeErrno(errno)}`;
    });
    return `connect failed: ${parts.join('; ')}`;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return code ? `connect failed: ${describeErrno(error as NodeJS.ErrnoException)}` : error.name;
}
