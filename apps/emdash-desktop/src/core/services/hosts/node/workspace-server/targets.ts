import type { SshWorkspaceServerTarget, WorkspaceServerTarget } from '../../api/targets';
import type { WorkspaceServerLayout } from './layout';

export function sshWorkspaceServerTarget(
  sshConnectionId: string,
  layout: WorkspaceServerLayout
): SshWorkspaceServerTarget {
  return {
    kind: 'ssh',
    sshConnectionId,
    socketPath: layout.socketPath,
  };
}

export function workspaceServerTargetKey(target: WorkspaceServerTarget): string {
  return `${target.kind}\0${target.sshConnectionId}\0${target.socketPath}`;
}
