export type SshWorkspaceServerTarget = {
  kind: 'ssh';
  sshConnectionId: string;
  socketPath: string;
};

export type WorkspaceServerTarget = SshWorkspaceServerTarget;
