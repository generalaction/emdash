/**
 * SSH Connection Configuration
 * Used for storing SSH connection settings
 */
export interface SshConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  sshConfigAlias?: string;
  /** 'key+password' = server 2FA (AuthenticationMethods publickey,password): key first, then password in one session. */
  authType: 'password' | 'key' | 'agent' | 'key+password';
  privateKeyPath?: string;
  useAgent?: boolean;
  forwardAgent?: boolean;
  proxyJump?: string;
  /**
   * Opt-in "Sync local settings" toggle: while true, this desktop mirrors its
   * local settings in this class (currently watcher exclusions) to this host.
   * Stored in connection metadata; absent means false.
   */
  syncLocalSettings?: boolean;
}

/**
 * Connection State
 * Represents the current state of an SSH connection
 */
export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export type SshHealthState = { status: 'ok' } | { status: 'degraded' };

export type SshConnectionUsage = Record<string, Array<{ id: string; name: string }>>;

/**
 * Test connection result
 * Returned when testing an SSH connection
 */
export interface ConnectionTestResult {
  success: boolean;
  error?: string;
  latency?: number;
  debugLogs?: string[];
}

/**
 * SSH Config Host entry parsed from ~/.ssh/config
 */
export interface SshConfigHost {
  host: string;
  hostname?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  identityAgent?: string;
  proxyJump?: string;
  proxyCommand?: string;
  forwardAgent?: boolean;
}
