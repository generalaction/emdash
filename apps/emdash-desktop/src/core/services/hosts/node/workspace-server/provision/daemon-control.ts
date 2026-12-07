import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import type { WorkspaceServerLayout } from '../layout';
import type { WorkspaceServerSshPort } from '../ports';

export class WorkspaceServerDaemonError extends Error {
  readonly name = 'WorkspaceServerDaemonError';
}

export class WorkspaceServerStartPendingError extends WorkspaceServerDaemonError {}

/** A best-effort stop can ignore a daemon failure, but must not launch after losing SSH. */
export function rethrowSshFailure(error: unknown): void {
  if (error instanceof SshConnectionFailure) throw error;
}

export class RemoteWorkspaceServerDaemon {
  constructor(private readonly ssh: WorkspaceServerSshPort) {}

  start(connectionId: string, layout: WorkspaceServerLayout, signal?: AbortSignal): Promise<void> {
    return this.run(connectionId, layout, 'start', signal);
  }

  stop(connectionId: string, layout: WorkspaceServerLayout, signal?: AbortSignal): Promise<void> {
    return this.run(connectionId, layout, 'stop', signal);
  }

  status(connectionId: string, layout: WorkspaceServerLayout, signal?: AbortSignal): Promise<void> {
    return this.run(connectionId, layout, 'status', signal);
  }

  async restart(
    connectionId: string,
    layout: WorkspaceServerLayout,
    signal?: AbortSignal
  ): Promise<void> {
    await this.stop(connectionId, layout, signal).catch(rethrowSshFailure);
    signal?.throwIfAborted();
    await this.start(connectionId, layout, signal);
  }

  private async run(
    connectionId: string,
    layout: WorkspaceServerLayout,
    action: 'start' | 'stop' | 'status',
    signal?: AbortSignal
  ): Promise<void> {
    const proxy = await this.ssh.ensureProxy(connectionId);
    const result = await proxy.exec(
      {
        command: layout.currentLauncher,
        args: [action, '--socket', layout.socketPath],
      },
      {
        signal,
        timeoutMs: 30_000,
        maxStdoutBytes: 64 * 1_024,
        maxStderrBytes: 64 * 1_024,
      }
    );
    if (result.exitCode !== 0) {
      const stderr = result.stderr.trim();
      const message = `Workspace-server ${action} failed: ${stderr || `exit ${result.exitCode}`}`;
      // Mirrors apps/workspace-server/src/index.ts, src/stderr.ts, src/daemon/start.ts and
      // src/daemon/probe.ts: only the post-spawn wait returns these redacted connect errors.
      // Exclude health-RPC timeouts: a wedged old socket can produce one before spawn.
      const postSpawnError =
        /^workspace-server failed: connect (?:ENOENT|ECONNREFUSED|ECONNRESET|ETIMEDOUT)(?:\s|$)/m;
      if (action === 'start' && result.exitCode === 1 && postSpawnError.test(result.stderr))
        throw new WorkspaceServerStartPendingError(message);
      throw new WorkspaceServerDaemonError(message);
    }
  }
}
