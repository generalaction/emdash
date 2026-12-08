import {
  assertFitsOneArgument,
  formatCommandLine,
  formatPosixTrampoline,
  type Command,
} from '@emdash/core/primitives/exec/api';
import type { Client, ClientChannel } from 'ssh2';
import type {
  SshClientProxy as SshClientProxyContract,
  SshExecOptions,
  SshExecResult,
  SshTcpTarget,
} from '@core/primitives/ssh/api/node/ssh-client-proxy';
import { execOnClient } from '../operations/exec';
import { openChannel } from '../operations/open-channel';
import { transportFailure } from '../operations/transport-error';

/**
 * Whether the POSIX sh family, fish, csh and tcsh all read `line` as the same words: no
 * backslash, `!`, newline or character beyond the Basic Multilingual Plane, and no word that
 * starts with `=` (zsh expands `=word`).
 */
function readAlikeEverywhere(line: string): boolean {
  return /^[^\\!\n\u{10000}-\u{10FFFF}]*$/u.test(line) && !/(?:^|\s)=/u.test(line);
}

/**
 * Stable reference to an ssh2 Client that survives reconnects.
 *
 * SSH-backed services hold a SshClientProxy rather than a raw Client.
 * SshConnectionManager calls update() each time
 * a connection is established (including after reconnect) and invalidate()
 * when the connection drops. Callers that access proxy.client at call time
 * therefore always get the current live Client without needing to be
 * rebuilt or replaced.
 */
export class SshClientProxy implements SshClientProxyContract {
  private _client: Client | null = null;
  private connectionLifetime = new AbortController();

  constructor(readonly connectionId: string) {}

  /** Called by SshConnectionManager when a connection becomes ready. */
  update(client: Client): void {
    const previousLifetime = this.connectionLifetime;
    this.connectionLifetime = new AbortController();
    this._client = client;
    previousLifetime.abort(transportFailure('SSH connection replaced'));
  }

  /** Called by SshConnectionManager when the connection drops. */
  invalidate(): void {
    this._client = null;
    this.connectionLifetime.abort(transportFailure('SSH connection is not available'));
  }

  /**
   * The live ssh2 Client. Throws if the connection is not currently
   * established. Callers should check isConnected first if they want to
   * avoid throwing.
   */
  get client(): Client {
    if (!this._client) {
      throw transportFailure('SSH connection is not available');
    }
    return this._client;
  }

  /** True while an active connection is held. */
  get isConnected(): boolean {
    return this._client !== null;
  }

  get connectionSignal(): AbortSignal {
    return this.connectionLifetime.signal;
  }

  async openTcpChannel(
    target: SshTcpTarget,
    options: { signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<ClientChannel> {
    const { client, signal } = this.captureConnection(options.signal);
    return openChannel(
      client,
      'TCP',
      (callback) => {
        client.forwardOut(
          target.sourceHost,
          target.sourcePort,
          target.remoteHost,
          target.remotePort,
          callback
        );
      },
      { ...options, signal }
    );
  }

  /** Opens an OpenSSH streamlocal channel through the current live connection. */
  forwardOutStreamLocal(
    socketPath: string,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<ClientChannel> {
    const { client, signal } = this.captureConnection(options?.signal);
    return openChannel(
      client,
      'streamlocal',
      (callback) => {
        client.openssh_forwardOutStreamLocal(socketPath, callback);
      },
      { ...options, signal }
    );
  }

  /**
   * Runs a structured command through the current live connection with bounded resources.
   * The server hands the line to the account's login shell, which need not be POSIX: a line
   * that every supported login shell reads the same goes as is; anything else runs through
   * `/bin/sh`.
   */
  exec(command: Command, options?: SshExecOptions): Promise<SshExecResult> {
    const line = formatCommandLine(command, 'posix');
    return this.runPosix(line, readAlikeEverywhere(line) ? line : undefined, options);
  }

  /** Runs an explicit POSIX shell script through `/bin/sh`, whatever the login shell is. */
  execScript(script: string, options?: SshExecOptions): Promise<SshExecResult> {
    return this.runPosix(script, undefined, options);
  }

  /**
   * The server passes the command to the login shell as one argument, which Linux caps at
   * 131,071 bytes; a longer line is refused with its size before anything is sent.
   */
  private runPosix(
    posixText: string,
    direct: string | undefined,
    options?: SshExecOptions
  ): Promise<SshExecResult> {
    const line = direct ?? formatPosixTrampoline(posixText);
    try {
      assertFitsOneArgument(line);
    } catch (error) {
      return Promise.reject(error);
    }
    const { client, signal } = this.captureConnection(options?.signal);
    return execOnClient(client, line, { ...options, signal });
  }

  /** Each operation stays bound to the physical connection on which it started. */
  private captureConnection(callerSignal?: AbortSignal): { client: Client; signal: AbortSignal } {
    return {
      client: this.client,
      signal: callerSignal
        ? AbortSignal.any([callerSignal, this.connectionLifetime.signal])
        : this.connectionLifetime.signal,
    };
  }
}
