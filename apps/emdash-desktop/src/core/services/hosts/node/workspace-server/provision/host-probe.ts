import { waitWithSignal } from '@emdash/shared/scheduling';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import type { WorkspaceServerSshPort } from '../ports';
import { readFramed } from './installer';

export const WINDOWS_SSH_UNSUPPORTED_MESSAGE = 'Windows SSH hosts are not supported';

export type RemoteHostInfo = { platform: 'posix'; home: string } | { platform: 'win32' };

const probeOptions = {
  timeoutMs: 10_000,
  maxStdoutBytes: 4_096,
  maxStderrBytes: 4_096,
} as const;

export class RemoteHostProbe {
  private cached: Promise<RemoteHostInfo> | undefined;

  constructor(
    private readonly connectionId: string,
    private readonly ssh: WorkspaceServerSshPort
  ) {}

  probe(signal?: AbortSignal): Promise<RemoteHostInfo> {
    if (this.cached) return signal ? waitWithSignal(this.cached, signal) : this.cached;

    const pending = this.probeUncached().catch((error: unknown) => {
      if (this.cached === pending) this.cached = undefined;
      throw error;
    });
    this.cached = pending;
    return signal ? waitWithSignal(pending, signal) : pending;
  }

  drop(): void {
    this.cached = undefined;
  }

  private async probeUncached(signal?: AbortSignal): Promise<RemoteHostInfo> {
    const proxy = await this.ssh.ensureProxy(this.connectionId);
    // Framed, so output the login shell prints around a command cannot become the answer.
    const platform = await readFramed(
      proxy,
      { script: 'uname -s; s=$?', args: [], command: 'uname', what: 'the remote platform' },
      { ...probeOptions, signal }
    ).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    if (platform instanceof SshConnectionFailure) throw platform;
    if (platform instanceof Error || platform.status !== '0') {
      const windows = await proxy.exec(
        { command: 'cmd.exe', args: ['/d', '/s', '/c', 'ver'] },
        { ...probeOptions, signal }
      );
      if (windows.exitCode === 0) return { platform: 'win32' };
      throw platform instanceof Error
        ? platform
        : new Error(`Remote platform probe failed: ${platform.stderr.trim() || platform.status}`);
    }
    const platformName = platform.output.trim();
    if (!platformName) {
      throw new Error('Remote platform probe returned an incomplete response');
    }
    if (/^(?:cygwin|mingw|msys)/i.test(platformName)) return { platform: 'win32' };

    const result = await readFramed(
      proxy,
      { script: 'printf "%s" "$HOME"; s=$?', args: [], command: 'printf', what: 'the remote home' },
      { ...probeOptions, signal }
    );
    if (result.status !== '0') {
      throw new Error(`Remote host probe failed: ${result.stderr.trim() || result.status}`);
    }
    const home = result.output.trim();
    if (!home) {
      throw new Error('Remote host probe returned an incomplete response');
    }

    return { platform: 'posix', home };
  }
}
