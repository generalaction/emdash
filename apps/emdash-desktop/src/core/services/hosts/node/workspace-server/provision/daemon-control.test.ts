import { redactAll } from '@emdash/shared/logger';
import { describe, expect, it } from 'vitest';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';
import { workspaceServerLayout } from '../layout';
import {
  RemoteWorkspaceServerDaemon,
  WorkspaceServerDaemonError,
  WorkspaceServerStartPendingError,
} from './daemon-control';

function launcherLine(message: string): string {
  return `${redactAll(`workspace-server failed: ${message}`)}\n`;
}

function start(home: string, exitCode: number, stderr: string) {
  const exec: SshClientProxy['exec'] = async () => ({ exitCode, stderr, stdout: '' });
  const daemon = new RemoteWorkspaceServerDaemon({
    ensureProxy: async () => ({ exec }) as SshClientProxy,
  });
  return daemon.start('machine', workspaceServerLayout(home));
}

describe('published workspace-server start diagnostics', () => {
  it.each([
    ['/home/alice', 'ENOENT', ''],
    ['/Users/alice', 'ECONNREFUSED', ''],
    ['/tmp/test-user', 'ECONNRESET', ''],
    ['/tmp/test-user', 'ETIMEDOUT', 'login shell finished\n'],
  ])('recognizes %s with %s regardless of trailing shell output', async (home, errno, after) => {
    const line = launcherLine(`connect ${errno} ${workspaceServerLayout(home).socketPath}`);
    await expect(start(home, 1, line + after)).rejects.toBeInstanceOf(
      WorkspaceServerStartPendingError
    );
  });

  const home = '/home/alice';
  const connectError = launcherLine(`connect ENOENT ${workspaceServerLayout(home).socketPath}`);
  // The two-line failure from workspace-server's daemon/start-cli.test.ts.
  it('does not mistake the server log location for a pending start', async () => {
    const dead = start(
      home,
      1,
      launcherLine(
        `serve child exited with code 42\nServer log: ${workspaceServerLayout(home).socketPath}.log`
      )
    );
    await expect(dead).rejects.toBeInstanceOf(WorkspaceServerDaemonError);
    await expect(dead).rejects.not.toBeInstanceOf(WorkspaceServerStartPendingError);
  });
  it.each([
    [126, connectError],
    [127, connectError],
    [1, launcherLine('Operation timed out after 1000ms')],
    [1, launcherLine('Permission denied')],
    [1, launcherLine('connect ENOENT_OTHER')],
    [1, `shell quoted: ${connectError}`],
  ] as const)('does not wait on exit %i with stderr %s', async (exitCode, stderr) => {
    const result = start(home, exitCode, stderr);
    await expect(result).rejects.toBeInstanceOf(WorkspaceServerDaemonError);
    await expect(result).rejects.not.toBeInstanceOf(WorkspaceServerStartPendingError);
  });
});
