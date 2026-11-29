import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import type { Secret } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import ssh2, { type BaseAgent, type ConnectConfig } from 'ssh2';
import type { SshConfig } from '@core/primitives/ssh/api';
import { sshConfigFromRow } from '@core/primitives/ssh/api';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import type { SshConnectionRow } from '@core/services/app-db/node/schema';
import {
  resolveSshConfig as defaultResolveSshConfig,
  type ResolvedSshConfig,
} from '../config/resolve-ssh-config';
import { findSshConfigHostByHostName, parseSshConfigFile } from '../config/sshConfigParser';
import {
  spawnProxyCommand as defaultSpawnProxyCommand,
  spawnProxyJump as defaultSpawnProxyJump,
  type ProxyTokens,
  type TransportResult,
} from '../transport/transports';
import {
  createHostKeyVerifier,
  defaultKnownHostsFiles,
  fileKnownHostsStore,
  loadKnownHosts,
  settleKnownHostsFiles,
  type HostKeyRejection,
  type KnownHostsStore,
} from './known-hosts';
import { buildAuthConfig, resolveManualAgentSshConfig } from './ssh-connect-auth';
import { applyForwardAgent } from './ssh-connect-forward-agent';

const { createAgent } = ssh2;

export interface SshConnectResult {
  config: ConnectConfig;
  cleanup: () => void;
  debugLogs: string[];
  /** Why the host key verifier refused the server, once it has; ssh2's own error is generic. */
  hostKeyRejection?: () => HostKeyRejection | undefined;
  /** Call on each ssh2 `handshake` event: the server has proven it holds its host key. */
  onHandshake?: () => void;
}

export type PersistedConnectInput = { kind: 'persisted'; row: SshConnectionRow };
export type TransientConnectInput = {
  kind: 'transient';
  config: SshConfig & { password?: string; passphrase?: string };
  previous?: SshConfig;
};
export type SshConnectInput = PersistedConnectInput | TransientConnectInput;

export interface SshConnectDeps {
  readFile: (path: string, encoding: BufferEncoding) => Promise<string>;
  getPassword: (connectionId: string, identity: string) => Promise<Secret<string> | null>;
  getPassphrase: (connectionId: string, identity: string) => Promise<Secret<string> | null>;
  resolveSshConfig: (alias: string) => Promise<ResolvedSshConfig>;
  findSshConfigByHostName: (hostname: string) => Promise<ResolvedSshConfig | undefined>;
  spawnProxyCommand: (command: string, tokens: ProxyTokens) => Omit<TransportResult, 'process'>;
  spawnProxyJump: (
    jumpSpec: string,
    destHost: string,
    destPort: number
  ) => Omit<TransportResult, 'process'>;
  createAgent: (socketPath: string) => BaseAgent;
  env: Record<string, string | undefined>;
  knownHosts: KnownHostsStore;
  homeDir: () => string;
  log?: Logger;
}

function defaultDeps(): SshConnectDeps {
  return {
    readFile,
    knownHosts: fileKnownHostsStore,
    homeDir: homedir,
    getPassword: async () => {
      throw new Error('Password lookup dependency was not provided');
    },
    getPassphrase: async () => {
      throw new Error('Passphrase lookup dependency was not provided');
    },
    resolveSshConfig: (alias) => defaultResolveSshConfig(alias),
    findSshConfigByHostName: async (hostname) => {
      const hosts = await parseSshConfigFile();
      const match = findSshConfigHostByHostName(hosts, hostname);
      return match ? await defaultResolveSshConfig(match.host).catch(() => undefined) : undefined;
    },
    spawnProxyCommand: (command, tokens) => defaultSpawnProxyCommand(command, tokens),
    spawnProxyJump: (jumpSpec, destHost, destPort) =>
      defaultSpawnProxyJump(jumpSpec, destHost, destPort),
    createAgent,
    env: process.env,
  };
}

function baseConfigForInput(input: SshConnectInput): SshConfig {
  return input.kind === 'persisted' ? sshConfigFromRow(input.row) : input.config;
}

export async function resolveSshConnectConfig(
  input: SshConnectInput,
  depsOverride: Partial<SshConnectDeps> = {}
): Promise<SshConnectResult> {
  const given = { ...defaultDeps(), ...depsOverride };
  // Agent lookup and known_hosts lookup may both ask ssh config about the same host.
  const sshConfigs = new Map<string, Promise<ResolvedSshConfig>>();
  const deps: SshConnectDeps = {
    ...given,
    resolveSshConfig: (alias) => {
      let config = sshConfigs.get(alias);
      if (!config) sshConfigs.set(alias, (config = given.resolveSshConfig(alias)));
      return config;
    },
  };
  const base = baseConfigForInput(input);
  const alias = base.sshConfigAlias;
  const resolved = alias ? await deps.resolveSshConfig(alias) : undefined;
  const shouldResolveHostForAgent = !alias && base.authType === 'agent';
  const agentResolved = shouldResolveHostForAgent
    ? await resolveManualAgentSshConfig(base.host, deps)
    : resolved;

  const host = resolved?.hostname || base.host;
  const port = resolved?.port ?? base.port;
  const username = resolved?.user || base.username;
  const authResult = await buildAuthConfig(input, base, agentResolved, deps);

  const config: ConnectConfig = {
    host,
    port,
    username,
    readyTimeout:
      resolved?.connectTimeout !== undefined
        ? resolved.connectTimeout * 1000
        : input.kind === 'transient'
          ? 10_000
          : 20_000,
    keepaliveInterval: resolved?.serverAliveInterval ? resolved.serverAliveInterval * 1000 : 60_000,
    keepaliveCountMax: resolved?.serverAliveCountMax ?? 3,
    ...authResult.config,
    strictVendor: false,
  };
  // Honour `AddressFamily` for direct connections; proxy transports ignore these flags.
  if (resolved?.addressFamily === 'inet') config.forceIPv4 = true;
  if (resolved?.addressFamily === 'inet6') config.forceIPv6 = true;

  const forwardAgent = resolved?.forwardAgent ?? base.forwardAgent === true;
  applyForwardAgent(config, forwardAgent, agentResolved, authResult, deps);

  // ssh2 accepts any host key without a verifier. Known hosts come from the files
  // OpenSSH would consult for this alias, or for a manual host as typed (its `Host`
  // blocks apply too), read now because ssh2 calls the verifier synchronously during key
  // exchange.
  const knownHostsConfig = resolved ?? (await resolveManualKnownHostsConfig(base.host, deps));
  const knownHostsFiles = await settleKnownHostsFiles(
    defaultKnownHostsFiles(deps.homeDir(), deps.env, knownHostsConfig),
    deps.knownHosts
  );
  const hostKeys = createHostKeyVerifier({
    host,
    port,
    ...(knownHostsConfig?.hostKeyAlias ? { hostKeyAlias: knownHostsConfig.hostKeyAlias } : {}),
    entries: await loadKnownHosts(
      [...knownHostsFiles.user, ...knownHostsFiles.global],
      deps.knownHosts
    ),
    ...(knownHostsFiles.user[0] ? { recordTo: knownHostsFiles.user[0] } : {}),
    store: deps.knownHosts,
    ...(deps.log ? { log: deps.log } : {}),
  });
  config.hostVerifier = hostKeys.verify;
  if (hostKeys.algorithms.length > 0) {
    // Move the key types on file to the front of ssh2's own list. It applies these in
    // order, and `prepend` skips a name that is still in the list, hence the `remove`.
    config.algorithms = {
      ...config.algorithms,
      serverHostKey: { remove: hostKeys.algorithms, prepend: hostKeys.algorithms, append: [] },
    };
  }

  let debugLogs: string[] = [];
  let cleanup = () => {};
  const tokens: ProxyTokens = { host, port, username, originalHost: alias ?? base.host };
  const proxyCommand = alias ? resolved?.proxyCommand : undefined;
  const proxyJump = resolved?.proxyJump ?? (!alias ? base.proxyJump : undefined);

  let transport: Omit<TransportResult, 'process'> | undefined;
  if (proxyCommand) {
    transport = deps.spawnProxyCommand(proxyCommand, tokens);
  } else if (proxyJump) {
    transport = deps.spawnProxyJump(proxyJump, host, port);
  }

  if (transport) {
    config.sock = transport.sock;
    cleanup = transport.cleanup;
    debugLogs = transport.debugLogs;
  }

  return {
    config,
    cleanup,
    debugLogs,
    hostKeyRejection: hostKeys.rejection,
    onHandshake: hostKeys.handshakeComplete,
  };
}

/**
 * The ssh config OpenSSH applies to a manual host, for its known_hosts settings only.
 * Without an OpenSSH client there is no ssh config to apply, so its defaults stand; any
 * other failure refuses the connection rather than guess which files hold the host's keys.
 */
async function resolveManualKnownHostsConfig(
  host: string,
  deps: SshConnectDeps
): Promise<ResolvedSshConfig | undefined> {
  try {
    return await deps.resolveSshConfig(host);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new SshConnectionFailure(
      'configuration',
      `Could not read the SSH config for ${host} to find its known_hosts files: ` +
        (error instanceof Error ? error.message : String(error)),
      { cause: error }
    );
  }
}

export function createSshConnectConfigResolver(deps: SshConnectDeps) {
  return async (input: SshConnectInput): Promise<SshConnectResult> =>
    await resolveSshConnectConfig(input, deps);
}
