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
