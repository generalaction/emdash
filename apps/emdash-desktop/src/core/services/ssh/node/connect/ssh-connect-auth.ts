// Auth assembly: password, key, and agent selection with IdentitiesOnly filtering.
import ssh2, {
  BaseAgent,
  type ConnectConfig,
  type IdentityCallback,
  type ParsedKey,
  type PublicKeyEntry,
  type SignCallback,
  type SigningRequestOptions,
} from 'ssh2';
import type { SshConfig } from '@core/primitives/ssh/api';
import {
  resolveAgentSocketFromResolved,
  type ResolvedSshConfig,
} from '../config/resolve-ssh-config';
import {
  assertPasswordDestination,
  effectiveSshConfig,
  expandSshKeyPath,
  readSshPrivateKey,
} from '../credentials/credential-identity';
import { resolveCredentialDraft } from '../credentials/resolve-credential-draft';
import type { SshConnectDeps, SshConnectInput } from './resolve-ssh-connect-config';

const { utils } = ssh2;

export interface AuthResult {
  config: Partial<ConnectConfig>;
  agentSocketPath?: string;
}

type AgentPublicKey = ParsedKey | Buffer | string | PublicKeyEntry;

function comparablePublicKey(key: AgentPublicKey): ParsedKey | Buffer | string {
  if (typeof key === 'object' && 'pubKey' in key) {
    const pubKey = key.pubKey;
    if (typeof pubKey === 'object' && 'pubKey' in pubKey) {
      return pubKey.pubKey;
    }
    return pubKey;
  }
  return key;
}

// Extends ssh2's BaseAgent so `isAgent()` (an instanceof check in ssh2's client
// config validation) accepts the wrapper; an `implements`-only class is silently
// dropped from the connect config and agent auth never runs.
class IdentityFilteredAgent extends BaseAgent {
  readonly kind = 'identity-filtered-agent';
  declare getStream?: BaseAgent['getStream'];

  constructor(
    readonly socketPath: string,
    private readonly agent: BaseAgent,
    private readonly allowedKeys: ParsedKey[]
  ) {
    super();
    if (agent.getStream) {
      this.getStream = agent.getStream.bind(agent);
    }
  }

  getIdentities(callback: IdentityCallback): void {
    this.agent.getIdentities((error, keys) => {
      if (error) {
        callback(error);
        return;
      }
      callback(
        undefined,
        keys?.filter((key) =>
          this.allowedKeys.some((allowedKey) => allowedKey.equals(comparablePublicKey(key)))
        ) ?? []
      );
    });
  }

  sign(
    pubKey: string | Buffer | ParsedKey,
    data: Buffer,
    optionsOrCallback?: SigningRequestOptions | SignCallback,
    callback?: SignCallback
  ): void {
    if (typeof optionsOrCallback === 'function') {
      this.agent.sign(pubKey, data, optionsOrCallback);
      return;
    }
    this.agent.sign(pubKey, data, optionsOrCallback ?? {}, callback);
  }
}

async function readIdentityKey(path: string, deps: SshConnectDeps): Promise<ParsedKey | undefined> {
  const data = await deps.readFile(expandSshKeyPath(path), 'utf-8').catch(() => undefined);
  if (!data) return undefined;
  const parsed = utils.parseKey(data);
  return parsed instanceof Error ? undefined : parsed;
}

async function readIdentityKeys(paths: string[], deps: SshConnectDeps): Promise<ParsedKey[]> {
  const keys: ParsedKey[] = [];
  for (const path of paths) {
    const publicKey = await readIdentityKey(`${path}.pub`, deps);
    const key = publicKey ?? (await readIdentityKey(path, deps));
    if (key) keys.push(key);
    // Like OpenSSH, also allow the IdentityFile's certificate held by the agent.
    const certificate = await readIdentityKey(`${path}-cert.pub`, deps);
    if (certificate) keys.push(certificate);
  }
  return keys;
}

export async function resolveManualAgentSshConfig(
  host: string,
  deps: SshConnectDeps
): Promise<ResolvedSshConfig | undefined> {
  const direct = await deps.resolveSshConfig(host).catch(() => undefined);
  if (direct) {
    const agentSocket = resolveAgentSocketFromResolved(direct, deps.env);
    if (agentSocket.kind !== 'unset') return direct;
  }

  return (await deps.findSshConfigByHostName(host).catch(() => undefined)) ?? direct;
}

export async function buildAuthConfig(
  input: SshConnectInput,
  base: SshConfig,
  resolved: ResolvedSshConfig | undefined,
  deps: SshConnectDeps
): Promise<AuthResult> {
  const effective = effectiveSshConfig(input.kind === 'transient' ? input.config : base, resolved);
  const previous = input.kind === 'transient' ? input.previous : base;
  assertPasswordDestination(base, effective);
  // Boundary disclosure: stored credentials leave `Secret` via .expose() only in this switch, where the ssh2 connect config is assembled.
  switch (base.authType) {
    case 'password': {
      const credentials = await resolveCredentialDraft(effective, previous, deps);
      const password = credentials.password?.expose();
      if (!password) throw new Error(`No password found for SSH connection '${base.name}'`);
      return { config: { password } };
    }

    case 'key': {
      const { privateKey, fingerprint } = await readSshPrivateKey(base, resolved, deps.readFile);
      const credentials = await resolveCredentialDraft(effective, previous, deps, fingerprint);
      const passphrase = credentials.passphrase?.expose();
      return { config: { privateKey, ...(passphrase ? { passphrase } : {}) } };
    }

    case 'key+password': {
      // Server 2FA (AuthenticationMethods publickey,password): the key succeeds
      // partially and the password is the second factor in the same session.
      const { privateKey, fingerprint } = await readSshPrivateKey(base, resolved, deps.readFile);
      const credentials = await resolveCredentialDraft(effective, previous, deps, fingerprint);
      const password = credentials.password?.expose();
      if (!password) throw new Error(`No password found for SSH connection '${base.name}'`);
      const passphrase = credentials.passphrase?.expose();
      return {
        config: {
          privateKey,
          ...(passphrase ? { passphrase } : {}),
          password,
          authHandler: ['publickey', 'password'],
        },
      };
    }

    case 'agent': {
      const agentSocket = resolved
        ? resolveAgentSocketFromResolved(resolved, deps.env)
        : { kind: 'unset' as const };
      const agent =
        agentSocket.kind === 'socket'
          ? agentSocket.path
          : agentSocket.kind === 'disabled'
            ? undefined
            : deps.env.SSH_AUTH_SOCK;
      if (agentSocket.kind === 'disabled') {
        throw new Error(`SSH agent is disabled by SSH config for connection '${base.name}'`);
      }
      if (!agent) throw new Error(`SSH agent socket not found for connection '${base.name}'`);
      if (resolved?.identitiesOnly && resolved.identityFile.length > 0) {
        const identityKeys = await readIdentityKeys(resolved.identityFile, deps);
        if (identityKeys.length === 0) {
          throw new Error(
            `IdentitiesOnly is enabled, but no IdentityFile public keys could be loaded for SSH connection '${base.name}'`
          );
        }
        return {
          config: {
            agent: new IdentityFilteredAgent(agent, deps.createAgent(agent), identityKeys),
          },
          agentSocketPath: agent,
        };
      }
      return { config: { agent }, agentSocketPath: agent };
    }
  }
}
