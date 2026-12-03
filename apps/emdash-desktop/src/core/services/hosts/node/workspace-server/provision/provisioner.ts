import {
  isNewerRelease,
  PROTOCOL_VERSION,
  protocolMajor,
  type WireInitializeResult,
} from '@emdash/core/workspace-server';
import type { Scope } from '@emdash/shared/concurrency';
import {
  retry,
  retrySchedules,
  systemClock,
  throwIfAborted,
  TimeoutError,
  type Clock,
} from '@emdash/shared/scheduling';
import type { SshWorkspaceServerTarget } from '../../../api/targets';
import type { HostStateModel } from '../../state-model';
import { WorkspaceServerProtocolError } from '../connect/protocol';
import type { WorkspaceServerDialer } from '../connect/wire-connection-manager';
import { workspaceServerLayout, type WorkspaceServerLayout } from '../layout';
import { sshWorkspaceServerTarget } from '../targets';
import type { RemoteWorkspaceServerDaemon } from './daemon-control';
import { WINDOWS_SSH_UNSUPPORTED_MESSAGE, type RemoteHostProbe } from './host-probe';
import {
  RemoteCommandMissingError,
  WorkspaceServerInstallError,
  type WorkspaceServerInstaller,
} from './installer';

export type WorkspaceServerProvisionErrorCode =
  | 'connection-failed'
  | 'unsupported-platform'
  | 'artifact-download-failed'
  | 'install-failed'
  | 'daemon-start-failed'
  | 'protocol-incompatible';

export class WorkspaceServerProvisionError extends Error {
  readonly name = 'WorkspaceServerProvisionError';
  /** Automatic recovery must stop; only an explicit user action may try again. */
  readonly manualRecovery: boolean;

  constructor(
    readonly code: WorkspaceServerProvisionErrorCode,
    message: string,
    options?: ErrorOptions & { manualRecovery?: boolean }
  ) {
    super(message, options);
    this.manualRecovery = options?.manualRecovery === true;
  }
}

type WorkspaceServerProvisionerDeps = {
  connectionId: string;
  scope: Scope;
  host: RemoteHostProbe;
  installer: WorkspaceServerInstaller;
  daemon: RemoteWorkspaceServerDaemon;
  model: Pick<HostStateModel, 'set' | 'remove'>;
  wire: Pick<WorkspaceServerDialer, 'dialOnce'>;
  devAutoUpdate?: boolean;
  logger?: { warn(message: string, metadata?: Record<string, unknown>): void };
  clock?: Clock;
};

type EnsureRun = {
  token: symbol;
  scope: Scope;
  promise: Promise<SshWorkspaceServerTarget>;
};

type DialOutcome =
  | { kind: 'ready'; handshake: WireInitializeResult }
  | { kind: 'client-outdated'; error: WorkspaceServerProtocolError }
  | { kind: 'server-outdated'; error: WorkspaceServerProtocolError }
  | { kind: 'unreachable'; error: unknown };

const daemonReadyRetrySchedule = retrySchedules.sequence([100, 250, 500, 1_000, 2_000]);
/** A server that keeps stopping is started automatically at most this often. */
export const AUTOMATIC_START_LIMIT = 3;
export const AUTOMATIC_START_WINDOW_MS = 10 * 60_000;

export class WorkspaceServerProvisioner {
  private run: EnsureRun | undefined;
  private target: SshWorkspaceServerTarget | undefined;
  private automaticStarts: number[] = [];
  private readonly dialOnce: WorkspaceServerDialer['dialOnce'];
  private readonly clock: Clock;

  constructor(private readonly deps: WorkspaceServerProvisionerDeps) {
    this.dialOnce = (target, options) => deps.wire.dialOnce(target, options);
    this.clock = deps.clock ?? systemClock;
  }

  /** `explicit`: a Connect or Retry asked for this run, so its start is not an automatic one. */
  ensure(options: { explicit?: boolean } = {}): Promise<SshWorkspaceServerTarget> {
    if (this.deps.scope.disposed) return Promise.reject(this.deps.scope.signal.reason);
    const connectionId = this.deps.connectionId;
    const cached = this.target;
    if (cached && !this.deps.devAutoUpdate) return Promise.resolve(cached);
    const existing = this.run;
    if (existing) return existing.promise;

    const runScope = this.deps.scope.child(`ensure:${connectionId}`);
    const run = runScope.run('provision', (signal) =>
      this.runEnsure(connectionId, signal, options.explicit === true)
    );
    const token = Symbol(connectionId);
    const promise = run
      .value()
      .then((target) => {
        if (this.run?.token === token && !this.deps.devAutoUpdate) {
          this.target = target;
        }
        return target;
      })
      .finally(() => {
        if (this.run?.token === token) this.run = undefined;
        void runScope.dispose();
      });
    const entry: EnsureRun = {
      token,
      scope: runScope,
      promise,
    };
    entry.promise.catch(() => {});
    this.run = entry;
    return entry.promise;
  }

  /** An explicit action started or replaced the server: automatic starts get their full bound. */
  resetAutomaticStarts(): void {
    this.automaticStarts = [];
  }

  /**
   * Forgets a previously provisioned target so the next ensure() re-verifies
   * the remote daemon. Call whenever the daemon may no longer be running
   * (connection lost, reconnect failed, explicit lifecycle operations).
   */
  drop(): void {
    this.target = undefined;
  }

  async cancel(): Promise<void> {
    const connectionId = this.deps.connectionId;
    this.target = undefined;
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    this.deps.model.remove(connectionId);
    await run.scope.dispose(new Error(`Workspace-server ensure cancelled for ${connectionId}`));
  }

  private async runEnsure(
    connectionId: string,
    signal: AbortSignal,
    explicit: boolean
  ): Promise<SshWorkspaceServerTarget> {
    if (explicit) this.resetAutomaticStarts();
    try {
      // Intentionally quiet until the outcome is known: routine ensures against
      // an already-running server must not flap the published status.
      let host;
      try {
        host = await this.deps.host.probe(signal);
      } catch (error) {
        throw provisionError('connection-failed', 'Could not inspect the remote machine', error);
      }
      throwIfAborted(signal);
      if (host.platform === 'win32') {
        throw provisionError('unsupported-platform', WINDOWS_SSH_UNSUPPORTED_MESSAGE);
      }

      const layout = workspaceServerLayout(host.home);
      const target = sshWorkspaceServerTarget(connectionId, layout);

      const outcome = await this.tryDial(target, signal);
      throwIfAborted(signal);
      switch (outcome.kind) {
        case 'ready': {
          const handshake =
            (await this.maybeDevUpdateRunningDaemon(
              connectionId,
              layout,
              target,
              outcome.handshake,
              signal
            )) ?? outcome.handshake;
          throwIfAborted(signal);
          this.publishHealthy(connectionId, handshake);
          return target;
        }
        case 'client-outdated':
          throw protocolError(outcome.error);
        case 'server-outdated':
          throw protocolError(outcome.error);
        case 'unreachable':
          break;
      }

      // Positive evidence that the installation is damaged (an invalid `current` link, or a manifest
      // that is missing, not a regular file, oversized or not a manifest); never a failed read.
      let damaged: string | undefined;
      let installed: string | undefined;
      try {
        installed = await this.deps.installer.installedVersion(connectionId, layout, signal);
      } catch (error) {
        if (!(error instanceof WorkspaceServerInstallError)) throw error;
        damaged = error.message;
      }
      throwIfAborted(signal);
      // A dial that timed out reached a server that is running but slow: never restart or replace
      // it, and let the connection's own handshake deadline decide.
      if ((installed !== undefined || damaged) && outcome.error instanceof TimeoutError)
        return target;
      // No server is running. Never downgrade: start an installed server this desktop can talk to,
      // stop at a newer protocol major, and install the matching version over an older one.
      // A failed read throws: the attempt is retried and nothing is installed or started.
      const manifest =
        installed === undefined
          ? undefined
          : await this.deps.installer.installedManifest(connectionId, layout, installed, signal);
      throwIfAborted(signal);
      if (manifest && 'damaged' in manifest) damaged = manifest.damaged;
      const major = manifest && 'protocolMajor' in manifest ? manifest.protocolMajor : undefined;
      if (major !== undefined && major > protocolMajor()) {
        throw protocolError(
          new WorkspaceServerProtocolError({
            type: 'protocol-incompatible',
            action: 'upgrade-client',
            clientProtocolVersion: PROTOCOL_VERSION,
            serverProtocolVersion: `${major}.0.0`,
          })
        );
      }
      // A damaged installation is repaired only with a version no older than the one it has.
      let version: string | undefined;
      if (damaged && installed !== undefined) {
        version = await this.deps.installer
          .availableVersion(connectionId, signal)
          .catch((error) => {
            // As in install(): a pointer that cannot be fetched or read ends the attempt, not a loop.
            throw error instanceof WorkspaceServerInstallError
              ? provisionError(error.code, error.message, error)
              : error;
          });
        throwIfAborted(signal);
        if (isNewerRelease(installed, version)) {
          throw new WorkspaceServerProvisionError(
            'daemon-start-failed',
            `The workspace server installation is damaged (${damaged}). Version ${installed} is newer than ${version}, which this app installs, so it was not replaced. Update Emdash, or repair the installation on the machine, then Retry.`,
            { manualRecovery: true }
          );
        }
      }
      // Every automatic start counts, including one that installs or repairs first.
      if (!explicit) this.countAutomaticStart(damaged);
      if (major !== protocolMajor()) await this.install(connectionId, layout, signal, version);
      throwIfAborted(signal);
      await this.start(connectionId, layout, signal);
      throwIfAborted(signal);

      const handshake = await this.waitUntilReady(target, signal);
      throwIfAborted(signal);
      this.publishHealthy(connectionId, handshake);
      return target;
    } catch (error) {
      if (signal.aborted) throw error;
      const failure =
        error instanceof WorkspaceServerProvisionError
          ? error
          : error instanceof RemoteCommandMissingError
            ? new WorkspaceServerProvisionError(
                'daemon-start-failed',
                `${error.message}. Emdash needs it to check the workspace server installation; install it, then Retry.`,
                { cause: error, manualRecovery: true }
              )
            : provisionError('connection-failed', 'Workspace-server provisioning failed', error);
      this.deps.model.set(connectionId, {
        status: 'failed',
        error: { code: failure.code, message: failure.message },
      });
      throw failure;
    }
  }

  /** Bounds automatic starts of an installed server so one that keeps stopping is not looped. */
  private countAutomaticStart(damaged: string | undefined): void {
    const now = this.clock.now();
    this.automaticStarts = this.automaticStarts.filter(
      (at) => now - at < AUTOMATIC_START_WINDOW_MS
    );
    if (this.automaticStarts.length >= AUTOMATIC_START_LIMIT) {
      // Automatic recovery stops here; the next start comes from an explicit Connect or Retry.
      this.deps.logger?.warn('Workspace server keeps stopping; not starting it automatically', {
        connectionId: this.deps.connectionId,
        damaged,
      });
      const window = `${AUTOMATIC_START_LIMIT} times in ${AUTOMATIC_START_WINDOW_MS / 60_000} minutes`;
      throw new WorkspaceServerProvisionError(
        'daemon-start-failed',
        damaged
          ? `The workspace server installation is damaged (${damaged}). It was repaired and started ${window} and is not repaired again automatically. Use Retry; if this repeats, delete ~/.emdash/workspace-server on the machine so it is installed again.`
          : `The workspace server stopped ${window} and is not started again automatically; use Retry or Start.`,
        { manualRecovery: true }
      );
    }
    this.automaticStarts.push(now);
  }

  private async maybeDevUpdateRunningDaemon(
    connectionId: string,
    layout: WorkspaceServerLayout,
    target: SshWorkspaceServerTarget,
    handshake: WireInitializeResult,
    signal: AbortSignal
  ): Promise<WireInitializeResult | null> {
    if (!this.deps.devAutoUpdate) return null;

    let availableVersion: string;
    try {
      availableVersion = await this.deps.installer.availableVersion(connectionId, signal);
    } catch (error) {
      throwIfAborted(signal);
      this.deps.logger?.warn('Could not resolve latest workspace-server dev version', {
        connectionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    throwIfAborted(signal);

    // Dev versions put a commit SHA before their timestamp, so SemVer order does not represent
    // build recency. Any different published dev artifact must replace the running one.
    if (availableVersion === handshake.server.appVersion) return null;
    await this.install(connectionId, layout, signal, availableVersion);
    throwIfAborted(signal);
    await this.restart(connectionId, layout, signal);
    throwIfAborted(signal);
    return await this.waitUntilReady(target, signal);
  }

  private async install(
    connectionId: string,
    layout: WorkspaceServerLayout,
    signal: AbortSignal,
    version?: string
  ): Promise<void> {
    this.deps.model.set(connectionId, {
      status: 'booting',
      detail: 'Installing workspace server',
    });
    try {
      await this.deps.installer.install({ connectionId, layout, signal, version });
    } catch (error) {
      if (error instanceof WorkspaceServerInstallError) {
        throw provisionError(error.code, error.message, error);
      }
      throw provisionError('install-failed', 'Workspace-server installation failed', error);
    }
  }

  private async start(
    connectionId: string,
    layout: WorkspaceServerLayout,
    signal: AbortSignal
  ): Promise<void> {
    this.deps.model.set(connectionId, {
      status: 'booting',
      detail: 'Starting workspace server',
    });
    try {
      await this.deps.daemon.start(connectionId, layout, signal);
    } catch (error) {
      throw provisionError('daemon-start-failed', 'Could not start the workspace server', error);
    }
  }

  private async restart(
    connectionId: string,
    layout: WorkspaceServerLayout,
    signal: AbortSignal
  ): Promise<void> {
    this.deps.model.set(connectionId, {
      status: 'booting',
      detail: 'Restarting workspace server',
    });
    try {
      await this.deps.daemon.restart(connectionId, layout, signal);
    } catch (error) {
      throw provisionError('daemon-start-failed', 'Could not restart the workspace server', error);
    }
  }

  private async waitUntilReady(
    target: SshWorkspaceServerTarget,
    signal: AbortSignal
  ): Promise<WireInitializeResult> {
    try {
      return await retry(() => this.dialOnce(target, { signal }), {
        clock: this.clock,
        schedule: daemonReadyRetrySchedule,
        signal,
        shouldRetry: (error) => !(error instanceof WorkspaceServerProtocolError),
      });
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof WorkspaceServerProtocolError) throw protocolError(error);
      throw provisionError(
        'daemon-start-failed',
        'The workspace server did not become ready',
        error
      );
    }
  }

  private async tryDial(
    target: SshWorkspaceServerTarget,
    signal: AbortSignal
  ): Promise<DialOutcome> {
    try {
      const handshake = await this.dialOnce(target, { signal });
      return { kind: 'ready', handshake };
    } catch (error) {
      throwIfAborted(signal);
      if (!(error instanceof WorkspaceServerProtocolError)) {
        return { kind: 'unreachable', error };
      }
      return error.details.action === 'upgrade-client'
        ? { kind: 'client-outdated', error }
        : { kind: 'server-outdated', error };
    }
  }

  private publishHealthy(connectionId: string, handshake: WireInitializeResult): void {
    this.deps.model.set(connectionId, {
      status: 'healthy',
      version: handshake.server.appVersion,
      startedAt: handshake.server.startedAt,
    });
  }
}

function protocolError(error: WorkspaceServerProtocolError): WorkspaceServerProvisionError {
  return provisionError('protocol-incompatible', error.message, error);
}

function provisionError(
  code: WorkspaceServerProvisionErrorCode,
  message: string,
  cause?: unknown
): WorkspaceServerProvisionError {
  const suffix = cause instanceof Error && cause.message !== message ? `: ${cause.message}` : '';
  return new WorkspaceServerProvisionError(code, `${message}${suffix}`, { cause });
}
