import type { ConnectionState, SshConfig } from '@core/primitives/ssh/api';

export function authLabel(connection: SshConfig): string {
  switch (connection.authType) {
    case 'password':
      return 'Password';
    case 'key':
      return connection.privateKeyPath ? `SSH key ${connection.privateKeyPath}` : 'SSH key';
    case 'key+password':
      return connection.privateKeyPath
        ? `SSH key + password ${connection.privateKeyPath}`
        : 'SSH key + password';
    case 'agent':
      return 'SSH agent';
  }
}

export function stateLabel(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'connecting':
      return 'Connecting';
    case 'reconnecting':
      return 'Reconnecting';
    case 'error':
      return 'Error';
    case 'disconnected':
      return 'Disconnected';
  }
}
