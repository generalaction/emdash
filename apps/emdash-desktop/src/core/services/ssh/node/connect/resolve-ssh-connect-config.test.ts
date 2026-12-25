import { PassThrough } from 'node:stream';
import { secret } from '@emdash/shared';
import type { ParsedKey, SignCallback } from 'ssh2';
import { BaseAgent, utils } from 'ssh2';
import { describe, expect, it, vi } from 'vitest';
import type { SshConfig } from '@core/primitives/ssh/api';
import type { SshConnectionRow } from '@core/services/app-db/node/schema';
import type { ResolvedSshConfig } from '../config/resolve-ssh-config';
import {
  createSshConnectConfigResolver,
  resolveSshConnectConfig,
  type SshConnectDeps,
} from './resolve-ssh-connect-config';

function baseConfig(partial: Partial<SshConfig> = {}): SshConfig {
  return {
    id: 'ssh-1',
    name: 'Conn',
    host: 'manual.example.com',
    port: 22,
    username: 'alice',
    authType: 'password',
    useAgent: false,
    ...partial,
  };
}

describe('testing edited credentials', () => {
  it.each([{ hostname: 'replacement.example.com' }, { user: 'other' }, { port: 2222 }])(
    'rejects a stale alias destination before retrieving a password: %j',
    async (change) => {
      const config = baseConfig({ sshConfigAlias: 'work' });
      const getPassword = vi.fn(async () => secret('original password'));
      await expect(
        resolveSshConnectConfig(
          { kind: 'transient', config, previous: config },
          deps({
            getPassword,
            resolveSshConfig: async () =>
              resolvedConfig({
                hostname: config.host,
                user: config.username,
                port: config.port,
                identityFile: [],
                identityAgentDisabled: false,
                identitiesOnly: false,
                forwardAgent: false,
                ...change,
              }),
          })
        )
      ).rejects.toThrow('SSH config changed');
      expect(getPassword).not.toHaveBeenCalled();
    }
  );

  it('uses a stored password for an unchanged connection with a blank draft password', async () => {
    const config = baseConfig();
    const getPassword = vi.fn(async () => secret('stored-password'));
    const result = await resolveSshConnectConfig(
      { kind: 'transient', config: { ...config, password: '' }, previous: config },
      deps({ getPassword })
    );
    expect(result.config.password).toBe('stored-password');
    expect(getPassword).toHaveBeenCalledWith(config.id, expect.any(String));
  });

  it('uses a stored passphrase for the same key', async () => {
    const config = baseConfig({ authType: 'key', privateKeyPath: '/keys/work' });
    const result = await resolveSshConnectConfig(
      { kind: 'transient', config, previous: config },
      deps({ getPassphrase: async () => secret('stored-passphrase') })
    );
    expect(result.config.passphrase).toBe('stored-passphrase');
  });
});

function resolvedConfig(overrides: Partial<ResolvedSshConfig> = {}): ResolvedSshConfig {
  return {
    hostname: 'dev.internal',
    user: 'alice',
    port: 22,
    identityFile: [],
    identityAgentDisabled: false,
    identitiesOnly: false,
    forwardAgent: false,
    ...overrides,
  };
}

const sign: BaseAgent['sign'] = (
  _pubKey,
  _data,
  callbackOrOptions?: SignCallback | object,
  callback?: SignCallback
) => {
  const cb = typeof callbackOrOptions === 'function' ? callbackOrOptions : callback;
  cb?.(undefined, Buffer.from('signature'));
};

function deps(overrides: Partial<SshConnectDeps> = {}): SshConnectDeps {
  return {
    readFile: async () => 'PRIVATE KEY',
    getPassword: async () => secret('stored-password'),
    getPassphrase: async () => null,
    resolveSshConfig: async () =>
      resolvedConfig({
        hostname: 'resolved.internal',
        user: 'resolved-user',
        port: 2201,
        identityFile: [],
        identityAgent: '/tmp/resolved-agent.sock',
        identityAgentDisabled: false,
        identitiesOnly: false,
        proxyCommand: undefined,
        proxyJump: undefined,
        forwardAgent: false,
      }),
    findSshConfigByHostName: async () => undefined,
    spawnProxyCommand: () => ({
      sock: new PassThrough(),
      cleanup: () => {},
      debugLogs: ['proxy-command'],
    }),
    spawnProxyJump: () => ({
      sock: new PassThrough(),
      cleanup: () => {},
      debugLogs: ['proxy-jump'],
    }),
    createAgent: () =>
      ({
        getIdentities: (callback) => callback(undefined, []),
        sign,
        getStream: (callback) => callback(undefined, new PassThrough()),
      }) satisfies BaseAgent,
    env: { SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
    knownHosts: { read: async () => null, append: async () => {} },
    homeDir: () => '/home/test',
    ...overrides,
  };
}

function parseFixturePublicKey(): ParsedKey {
  const parsed = utils.parseKey(
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILI4wa2zRZoB26D015dsafYmu3jDCI7rh26bFXZrUiAp test-key'
  );
  if (parsed instanceof Error) throw parsed;
  return parsed;
}

function parseOtherFixturePublicKey(): ParsedKey {
  const parsed = utils.parseKey(
    'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDirp5l3HstiHjo9xk1xLcKc7sa5iwQll5OPktBKCnbUjJN6VoE+muKOczApr6ktC3lMShukoUU15w91Pqg+g4oox7qgf+lfQE3IAQH0oVl9mCHS/gngg6I7QocwE2ShMV4au6uw+SphEnQcvgKpipF0g3LWyANTqNQg64MPldnOWkNdvV+1mgJ6L04dJaswpvOJslzrgkUzu1SgrpWXrhiI+DGw1c4lgxOt6VUlh5u2w2skWaHdddAAENW61Yxhvwjois2zzOPGx/pzo3a0peST0bgQMoqKniDRvMOYP99EQ9D28uLn035mzKNYIooTc9lK/C2jItA3fwq9PHfCM1D other-key'
  );
  if (parsed instanceof Error) throw parsed;
  return parsed;
}

function row(partial: Partial<SshConnectionRow> = {}): SshConnectionRow {
  return {
    id: 'ssh-1',
    name: 'Stored',
    host: 'stored.example.com',
    port: 22,
    username: 'alice',
    authType: 'agent',
    privateKeyPath: null,
    useAgent: 1,
    metadata: null,
    shouldConnect: null,
    createdAt: '2026-05-20T00:00:00.000Z',
    updatedAt: '2026-05-20T00:00:00.000Z',
    ...partial,
  };
}

describe('resolveSshConnectConfig', () => {
  it.each(['transient', 'persisted'] as const)(
    'uses a key override with an SSH config target for %s connections',
    async (kind) => {
      const override = 'C:/Users/alice/.ssh/id_ed25519';
      const readFiles: string[] = [];
      const input =
        kind === 'transient'
          ? {
              kind,
              config: baseConfig({
                authType: 'key',
                sshConfigAlias: 'work.internal',
                privateKeyPath: override,
              }),
            }
          : {
              kind,
              row: row({
                authType: 'key',
                metadata: { sshConfigAlias: 'work.internal' },
                privateKeyPath: override,
              }),
            };
      const result = await resolveSshConnectConfig(
        input,
        deps({
          readFile: async (path) => {
            readFiles.push(path);
            return 'OVERRIDE KEY';
          },
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'resolved.internal',
              user: 'alice',
              port: 2222,
              identityFile: ['C:/Users/alice/.ssh/id_rsa'],
              identityAgentDisabled: false,
              identitiesOnly: false,
              forwardAgent: false,
              proxyJump: 'bastion',
            }),
        })
      );
      expect(readFiles).toEqual([override]);
      expect(result.config).toMatchObject({
        host: 'resolved.internal',
        port: 2222,
        privateKey: 'OVERRIDE KEY',
      });
      expect(result.debugLogs).toEqual(['proxy-jump']);
    }
  );

  it('uses ssh -G as authoritative for alias-backed ProxyCommand', async () => {
    const spawned: string[] = [];
    const result = await resolveSshConnectConfig(
      {
        kind: 'transient',
        config: baseConfig({
          sshConfigAlias: 'corp-dev',
          authType: 'agent',
        }),
      },
      deps({
        resolveSshConfig: async () =>
          resolvedConfig({
            hostname: 'dev.internal',
            user: 'deploy',
            port: 2222,
            identityFile: [],
            identityAgent: '/tmp/agent.sock',
            identityAgentDisabled: false,
            identitiesOnly: false,
            proxyCommand: 'cloudflared access ssh --hostname %h',
            proxyJump: 'ignored-because-command-wins',
            forwardAgent: true,
          }),
        spawnProxyCommand: (command, tokens) => {
          spawned.push(`${command} ${tokens.host}:${tokens.port} ${tokens.username}`);
          return {
            sock: new PassThrough(),
            cleanup: () => {},
            debugLogs: ['command debug'],
          };
        },
      })
    );

    expect(result.config).toMatchObject({
      host: 'dev.internal',
      port: 2222,
      username: 'deploy',
      agent: '/tmp/agent.sock',
      agentForward: true,
      strictVendor: false,
    });
    expect(result.config.sock).toBeDefined();
    expect(spawned).toEqual(['cloudflared access ssh --hostname %h dev.internal:2222 deploy']);
    expect(result.debugLogs).toEqual(['command debug']);
  });

  it('ignores manual ProxyCommand but supports manual ProxyJump and ForwardAgent', async () => {
    const jumps: string[] = [];
    const result = await resolveSshConnectConfig(
      {
        kind: 'transient',
        config: {
          ...baseConfig({
            authType: 'password',
            forwardAgent: true,
            proxyJump: 'bastion',
          }),
          password: 'secret',
          proxyCommand: 'not part of SshConfig but should not execute',
        } as SshConfig & { password: string; proxyCommand: string },
      },
      deps({
        spawnProxyCommand: () => {
          throw new Error('manual proxy command must not execute');
        },
        spawnProxyJump: (jumpSpec, host, port) => {
          jumps.push(`${jumpSpec}->${host}:${port}`);
          return {
            sock: new PassThrough(),
            cleanup: () => {},
            debugLogs: ['jump debug'],
          };
        },
      })
    );

    expect(result.config).toMatchObject({
      host: 'manual.example.com',
      port: 22,
      username: 'alice',
      password: 'secret',
      agentForward: true,
      agent: '/tmp/default-agent.sock',
    });
    expect(jumps).toEqual(['bastion->manual.example.com:22']);
    expect(result.debugLogs).toEqual(['jump debug']);
  });

  it('honors alias-resolved IdentityAgent none and SSH_AUTH_SOCK values', async () => {
    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
        },
        deps({
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'dev.internal',
              user: 'alice',
              port: 22,
              identityFile: [],
              identityAgent: undefined,
              identityAgentDisabled: true,
              identitiesOnly: false,
              proxyCommand: undefined,
              proxyJump: undefined,
              forwardAgent: false,
            }),
        })
      )
    ).rejects.toThrow('SSH agent is disabled');

    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
        },
        deps({
          env: { SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'dev.internal',
              user: 'alice',
              port: 22,
              identityFile: [],
              identityAgent: 'SSH_AUTH_SOCK',
              identityAgentDisabled: false,
              identitiesOnly: false,
              proxyCommand: undefined,
              proxyJump: undefined,
              forwardAgent: false,
            }),
        })
      )
    ).resolves.toMatchObject({
      config: { agent: '/tmp/default-agent.sock' },
    });
  });

  it('limits alias-backed agent auth to IdentityFile keys when IdentitiesOnly is enabled', async () => {
    const readFiles: string[] = [];
    const allowedKey = parseFixturePublicKey();
    const deniedKey = parseOtherFixturePublicKey();
    const result = await resolveSshConnectConfig(
      {
        kind: 'transient',
        config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
      },
      deps({
        readFile: async (path) => {
          readFiles.push(path);
          return 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILI4wa2zRZoB26D015dsafYmu3jDCI7rh26bFXZrUiAp test-key';
        },
        env: { SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
        createAgent: () =>
          ({
            getIdentities: (callback) =>
              callback(undefined, [{ pubKey: { pubKey: allowedKey } }, deniedKey]),
            sign,
            getStream: (callback) => callback(undefined, new PassThrough()),
          }) satisfies BaseAgent,
        resolveSshConfig: async () =>
          resolvedConfig({
            hostname: 'dev.internal',
            user: 'alice',
            port: 22,
            identityFile: ['~/.ssh/corp_ed25519'],
            identityAgent: 'SSH_AUTH_SOCK',
            identityAgentDisabled: false,
            identitiesOnly: true,
            proxyCommand: undefined,
            proxyJump: undefined,
            forwardAgent: false,
          }),
      })
    );

    expect(readFiles).toEqual([
      expect.stringContaining('/.ssh/corp_ed25519.pub'),
      expect.stringContaining('/.ssh/corp_ed25519-cert.pub'),
    ]);
    expect(result.config.agent).toEqual(
      expect.objectContaining({ kind: 'identity-filtered-agent' })
    );
    const agent = result.config.agent as BaseAgent;
    const identities = await new Promise<unknown[]>((resolve, reject) => {
      agent.getIdentities((error, keys) => {
        if (error) reject(error);
        else resolve(keys ?? []);
      });
    });
    expect(identities).toHaveLength(1);
    const signature = await new Promise<Buffer>((resolve, reject) => {
      agent.sign(allowedKey, Buffer.from('payload'), (error, signed) => {
        if (error) reject(error);
        else resolve(signed ?? Buffer.alloc(0));
      });
    });
    expect(signature.toString()).toBe('signature');
    await expect(
      new Promise((resolve, reject) => {
        agent.getStream?.((error, stream) => {
          if (error) reject(error);
          else resolve(stream);
        });
      })
    ).resolves.toBeInstanceOf(PassThrough);
  });

  it('produces an agent ssh2 accepts: IdentityFilteredAgent must pass the instanceof check', async () => {
    const result = await resolveSshConnectConfig(
      {
        kind: 'transient',
        config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
      },
      deps({
        readFile: async () =>
          'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILI4wa2zRZoB26D015dsafYmu3jDCI7rh26bFXZrUiAp test-key',
        resolveSshConfig: async () =>
          resolvedConfig({
            hostname: 'dev.internal',
            user: 'alice',
            port: 22,
            identityFile: ['~/.ssh/corp_ed25519'],
            identityAgent: '/tmp/auth-agent.sock',
            identityAgentDisabled: false,
            identitiesOnly: true,
            proxyCommand: undefined,
            proxyJump: undefined,
            forwardAgent: false,
          }),
      })
    );

    // ssh2's client config validation keeps a custom agent only when
    // isAgent(val) holds, and isAgent is `val instanceof BaseAgent`.
    expect(result.config.agent).toBeInstanceOf(BaseAgent);
  });

  it('does not expose agent getStream when the wrapped agent does not support it', async () => {
    const result = await resolveSshConnectConfig(
      {
        kind: 'transient',
        config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
      },
      deps({
        readFile: async () =>
          'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILI4wa2zRZoB26D015dsafYmu3jDCI7rh26bFXZrUiAp test-key',
        createAgent: () =>
          ({
            getIdentities: (callback) => callback(undefined, [parseFixturePublicKey()]),
            sign,
          }) satisfies BaseAgent,
        resolveSshConfig: async () =>
          resolvedConfig({
            hostname: 'dev.internal',
            user: 'alice',
            port: 22,
            identityFile: ['~/.ssh/corp_ed25519'],
            identityAgent: 'SSH_AUTH_SOCK',
            identityAgentDisabled: false,
            identitiesOnly: true,
            proxyCommand: undefined,
            proxyJump: undefined,
            forwardAgent: false,
          }),
      })
    );

    const agent = result.config.agent as BaseAgent;
    expect('getStream' in agent).toBe(false);
    expect(agent.getStream).toBeUndefined();
  });

  it('rejects IdentitiesOnly when no IdentityFile public or private keys can be loaded', async () => {
    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
        },
        deps({
          readFile: async () => {
            throw new Error('missing key');
          },
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'dev.internal',
              user: 'alice',
              port: 22,
              identityFile: ['~/.ssh/missing'],
              identityAgent: '/tmp/auth-agent.sock',
              identityAgentDisabled: false,
              identitiesOnly: true,
              proxyCommand: undefined,
              proxyJump: undefined,
              forwardAgent: false,
            }),
        })
      )
    ).rejects.toThrow('IdentitiesOnly is enabled');
  });

  it('uses SSH_AUTH_SOCK for ForwardAgent yes even when IdentityAgent disables auth agent selection', async () => {
    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: {
            ...baseConfig({
              sshConfigAlias: 'corp-dev',
              authType: 'password',
              host: 'dev.internal',
            }),
            password: 'pw',
          },
        },
        deps({
          env: { SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'dev.internal',
              user: 'alice',
              port: 22,
              identityFile: [],
              identityAgent: undefined,
              identityAgentDisabled: true,
              identitiesOnly: false,
              proxyCommand: undefined,
              proxyJump: undefined,
              forwardAgent: true,
            }),
        })
      )
    ).resolves.toMatchObject({
      config: {
        password: 'pw',
        agentForward: true,
        agent: '/tmp/default-agent.sock',
      },
    });
  });

  it('fails clearly when required auth or forwarding credentials are unavailable', async () => {
    await expect(
      resolveSshConnectConfig(
        { kind: 'persisted', row: row({ authType: 'password' }) },
        deps({ getPassword: async () => null })
      )
    ).rejects.toThrow('Enter a password');

    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: baseConfig({ authType: 'key', privateKeyPath: undefined }),
        },
        deps({
          resolveSshConfig: async () =>
            resolvedConfig({
              ...(await deps().resolveSshConfig('x')),
              identityFile: [],
            }),
        })
      )
    ).rejects.toThrow('Private key path is required');

    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: baseConfig({ authType: 'agent' }),
        },
        deps({
          env: {},
          resolveSshConfig: async () => {
            throw new Error('no matching ssh config');
          },
          findSshConfigByHostName: async () => undefined,
        })
      )
    ).rejects.toThrow('SSH agent socket not found');

    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: { ...baseConfig({ authType: 'password', forwardAgent: true }), password: 'pw' },
        },
        deps({ env: {} })
      )
    ).rejects.toThrow('no SSH agent socket is available');
  });

  it('preserves legacy manual agent connections that resolve IdentityAgent by host', async () => {
    const resolvedAliases: string[] = [];
    const result = await resolveSshConnectConfig(
      {
        kind: 'persisted',
        row: row({ host: 'legacy-host', authType: 'agent', metadata: null }),
      },
      deps({
        env: { SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
        resolveSshConfig: async (alias) => {
          resolvedAliases.push(alias);
          return {
            hostname: 'should-not-override.example.com',
            user: 'should-not-override',
            port: 2200,
            identityFile: [],
            identityAgent: '/tmp/legacy-agent.sock',
            identityAgentDisabled: false,
            identitiesOnly: false,
            proxyCommand: 'should-not-run',
            proxyJump: 'should-not-run',
            forwardAgent: false,
          };
        },
        spawnProxyCommand: () => {
          throw new Error('manual host proxy command must not execute');
        },
        spawnProxyJump: () => {
          throw new Error('manual host proxy jump must not execute');
        },
      })
    );

    expect(resolvedAliases).toEqual(['legacy-host']);
    expect(result.config).toMatchObject({
      host: 'legacy-host',
      port: 22,
      username: 'alice',
      agent: '/tmp/legacy-agent.sock',
    });
    expect(result.config.sock).toBeUndefined();
  });

  it('preserves legacy IdentityAgent lookup when the row host is the resolved HostName', async () => {
    const resolvedAliases: string[] = [];
    const result = await resolveSshConnectConfig(
      {
        kind: 'persisted',
        row: row({ host: 'dev.internal', authType: 'agent', metadata: null }),
      },
      deps({
        env: { SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
        resolveSshConfig: async (alias) => {
          resolvedAliases.push(alias);
          if (alias === 'dev.internal') {
            return {
              hostname: 'dev.internal',
              user: 'alice',
              port: 22,
              identityFile: [],
              identityAgent: undefined,
              identityAgentDisabled: false,
              identitiesOnly: false,
              proxyCommand: undefined,
              proxyJump: undefined,
              forwardAgent: false,
            };
          }
          return {
            hostname: 'dev.internal',
            user: 'alice',
            port: 22,
            identityFile: [],
            identityAgent: '/tmp/legacy-hostname-agent.sock',
            identityAgentDisabled: false,
            identitiesOnly: false,
            proxyCommand: undefined,
            proxyJump: undefined,
            forwardAgent: false,
          };
        },
        findSshConfigByHostName: async (hostname) =>
          hostname === 'dev.internal'
            ? {
                hostname: 'dev.internal',
                user: 'alice',
                port: 22,
                identityFile: [],
                identityAgent: '/tmp/legacy-hostname-agent.sock',
                identityAgentDisabled: false,
                identitiesOnly: false,
                proxyCommand: undefined,
                proxyJump: undefined,
                forwardAgent: false,
              }
            : undefined,
      })
    );

    expect(resolvedAliases).toEqual(['dev.internal']);
    expect(result.config).toMatchObject({
      host: 'dev.internal',
      username: 'alice',
      agent: '/tmp/legacy-hostname-agent.sock',
    });
  });

  it('uses ForwardAgent socket values from ssh config instead of the default agent', async () => {
    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: {
            ...baseConfig({
              sshConfigAlias: 'corp-dev',
              authType: 'password',
              host: 'dev.internal',
            }),
            password: 'pw',
          },
        },
        deps({
          env: { WORK_AGENT: '/tmp/work-agent.sock', SSH_AUTH_SOCK: '/tmp/default-agent.sock' },
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'dev.internal',
              user: 'alice',
              port: 22,
              identityFile: [],
              identityAgent: undefined,
              identityAgentDisabled: false,
              identitiesOnly: false,
              proxyCommand: undefined,
              proxyJump: undefined,
              forwardAgent: true,
              forwardAgentValue: '$WORK_AGENT',
            }),
        })
      )
    ).resolves.toMatchObject({
      config: {
        agentForward: true,
        agent: '/tmp/work-agent.sock',
      },
    });
  });

  it('rejects split auth and forwarding agent sockets when using agent auth', async () => {
    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
        },
        deps({
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'dev.internal',
              user: 'alice',
              port: 22,
              identityFile: [],
              identityAgent: '/tmp/auth-agent.sock',
              identityAgentDisabled: false,
              identitiesOnly: false,
              proxyCommand: undefined,
              proxyJump: undefined,
              forwardAgent: true,
              forwardAgentValue: '/tmp/forward-agent.sock',
            }),
        })
      )
    ).rejects.toThrow('different SSH agent sockets');
  });

  it('rejects split ForwardAgent sockets when IdentitiesOnly wraps agent auth', async () => {
    await expect(
      resolveSshConnectConfig(
        {
          kind: 'transient',
          config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
        },
        deps({
          readFile: async () =>
            'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILI4wa2zRZoB26D015dsafYmu3jDCI7rh26bFXZrUiAp test-key',
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'dev.internal',
              user: 'alice',
              port: 22,
              identityFile: ['~/.ssh/corp_ed25519'],
              identityAgent: '/tmp/auth-agent.sock',
              identityAgentDisabled: false,
              identitiesOnly: true,
              proxyCommand: undefined,
              proxyJump: undefined,
              forwardAgent: true,
              forwardAgentValue: '/tmp/forward-agent.sock',
            }),
        })
      )
    ).rejects.toThrow('different SSH agent sockets');
  });

  it('installs a known_hosts verifier that reads the files ssh config resolves', async () => {
    const key = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from('ssh-ed25519'),
      Buffer.from([0, 0, 0, 3]),
      Buffer.from('abc'),
    ]);
    const otherKey = Buffer.concat([key.subarray(0, 19), Buffer.from('xyz')]);
    const read = vi.fn(async (path: string) =>
      path === '/home/test/.ssh/custom_hosts'
        ? `[resolved.internal]:2201 ssh-ed25519 ${key.toString('base64')}\n`
        : null
    );
    const resolve = () =>
      resolveSshConnectConfig(
        {
          kind: 'persisted',
          row: row({
            authType: 'password',
            host: 'resolved.internal',
            port: 2201,
            username: 'resolved-user',
            metadata: { sshConfigAlias: 'work' },
          }),
        },
        deps({
          knownHosts: { read, append: async () => {} },
          resolveSshConfig: async () =>
            resolvedConfig({
              hostname: 'resolved.internal',
              user: 'resolved-user',
              port: 2201,
              identityFile: [],
              identityAgentDisabled: false,
              identitiesOnly: false,
              forwardAgent: false,
              userKnownHostsFile: ['~/.ssh/custom_hosts'],
              globalKnownHostsFile: [],
            }),
        })
      );
    const result = await resolve();

    expect(read.mock.calls.map(([path]) => path)).toEqual(['/home/test/.ssh/custom_hosts']);
    const verify = result.config.hostVerifier as (key: Buffer) => boolean;
    expect(verify(key)).toBe(true);
    expect(result.hostKeyRejection?.()).toBeUndefined();
    // Each connection gets its own verifier, which pins the first key it accepted.
    const next = await resolve();
    expect((next.config.hostVerifier as (key: Buffer) => boolean)(otherKey)).toBe(false);
    const message = next.hostKeyRejection?.()?.message ?? '';
    expect(message).toContain('resolved.internal:2201 has changed');
    // The recovery command edits the file that holds the stale line, not ssh-keygen's default.
    expect(message).toMatch(
      /ssh-keygen -f \S*custom_hosts\S* -R \S*\[resolved\.internal\]:2201\S*$/
    );
    // The server is asked for the key type on file first, as OpenSSH would ask.
    expect(result.config.algorithms).toEqual({
      serverHostKey: { remove: ['ssh-ed25519'], prepend: ['ssh-ed25519'], append: [] },
    });
  });

  it('reads the known_hosts files ssh config sets for a manual host', async () => {
    const read = vi.fn(async (_path: string) => null);
    const resolveSshConfig = vi.fn(async () => ({
      hostname: 'dev.example.com',
      user: 'someone-else',
      port: 2222,
      identityFile: [],
      identityAgentDisabled: false,
      identitiesOnly: false,
      forwardAgent: false,
      userKnownHostsFile: ['/home/test/corp_known_hosts'],
      globalKnownHostsFile: ['/opt/corp/ssh_known_hosts'],
    }));
    const result = await resolveSshConnectConfig(
      {
        kind: 'persisted',
        row: row({ authType: 'password', host: 'dev.example.com', port: 22 }),
      },
      deps({ knownHosts: { read, append: async () => {} }, resolveSshConfig })
    );

    expect(resolveSshConfig).toHaveBeenCalledWith('dev.example.com');
    expect(read.mock.calls.map(([path]) => path)).toEqual([
      '/home/test/corp_known_hosts',
      '/opt/corp/ssh_known_hosts',
    ]);
    // Only the known_hosts settings apply; the manual destination stays as entered.
    expect(result.config).toMatchObject({ host: 'dev.example.com', port: 22 });
  });

  it('uses the default known_hosts files for a manual host when ssh is not installed', async () => {
    const read = vi.fn(async (_path: string) => null);
    await resolveSshConnectConfig(
      { kind: 'persisted', row: row({ authType: 'password' }) },
      deps({
        knownHosts: { read, append: async () => {} },
        resolveSshConfig: async () => {
          throw Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' });
        },
      })
    );
    expect(read.mock.calls.map(([path]) => path)).toContain('/home/test/.ssh/known_hosts');
  });

  it('refuses a manual host when its ssh config cannot be read', async () => {
    await expect(
      resolveSshConnectConfig(
        { kind: 'persisted', row: row({ authType: 'password' }) },
        deps({
          resolveSshConfig: async () => {
            throw new Error('/home/test/.ssh/config line 3: Bad configuration option');
          },
        })
      )
    ).rejects.toMatchObject({
      kind: 'configuration',
      message: expect.stringContaining('Bad configuration option'),
    });
  });

  it('leaves the host key algorithm order alone for a host with no key on file', async () => {
    const result = await resolveSshConnectConfig(
      { kind: 'persisted', row: row({ authType: 'password' }) },
      deps()
    );
    expect(result.config.hostVerifier).toBeTypeOf('function');
    expect(result.config.algorithms).toBeUndefined();
  });

  it('refuses to connect when a known_hosts file cannot be read', async () => {
    await expect(
      resolveSshConnectConfig(
        { kind: 'persisted', row: row({ authType: 'password' }) },
        deps({
          knownHosts: {
            read: async () => {
              throw new Error('EACCES: permission denied');
            },
            append: async () => {},
          },
        })
      )
    ).rejects.toThrow('Cannot read SSH known hosts file /home/test/.ssh/known_hosts');
  });

  it('creates a production resolver with explicit credential dependencies', async () => {
    const resolver = createSshConnectConfigResolver({
      ...deps(),
      getPassword: async (id) => secret(`password-for-${id}`),
    });

    await expect(
      resolver({
        kind: 'persisted',
        row: row({ authType: 'password' }),
      })
    ).resolves.toMatchObject({
      config: { password: 'password-for-ssh-1' },
    });
  });

  it('returns the live proxy debug log array rather than a one-time snapshot', async () => {
    const debugLogs: string[] = [];
    const result = await resolveSshConnectConfig(
      {
        kind: 'transient',
        config: { ...baseConfig({ authType: 'password', proxyJump: 'bastion' }), password: 'pw' },
      },
      deps({
        spawnProxyJump: () => ({
          sock: new PassThrough(),
          cleanup: () => {},
          debugLogs,
        }),
      })
    );

    debugLogs.push('late stderr');
    expect(result.debugLogs).toContain('late stderr');
  });

  it('preserves ConnectTimeout 0 as an infinite ssh2 ready timeout', async () => {
    const result = await resolveSshConnectConfig(
      {
        kind: 'transient',
        config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
      },
      deps({
        resolveSshConfig: async () =>
          resolvedConfig({
            hostname: 'dev.internal',
            user: 'deploy',
            port: 22,
            identityFile: [],
            identityAgent: '/tmp/agent.sock',
            identityAgentDisabled: false,
            identitiesOnly: false,
            proxyCommand: undefined,
            proxyJump: undefined,
            forwardAgent: false,
            connectTimeout: 0,
          }),
      })
    );

    expect(result.config.readyTimeout).toBe(0);
  });

  it.each<[('inet' | 'inet6')?, { forceIPv4?: boolean; forceIPv6?: boolean }?]>([
    ['inet', { forceIPv4: true }],
    ['inet6', { forceIPv6: true }],
    [undefined, {}],
  ])('maps AddressFamily %s to the ssh2 family flags', async (addressFamily, flags = {}) => {
    const result = await resolveSshConnectConfig(
      {
        kind: 'transient',
        config: baseConfig({ sshConfigAlias: 'corp-dev', authType: 'agent' }),
      },
      deps({
        resolveSshConfig: async () =>
          resolvedConfig({
            hostname: 'dev.internal',
            user: 'deploy',
            port: 22,
            identityFile: [],
            identityAgent: '/tmp/agent.sock',
            identityAgentDisabled: false,
            identitiesOnly: false,
            forwardAgent: false,
            ...(addressFamily ? { addressFamily } : {}),
          }),
      })
    );

    expect(result.config.forceIPv4).toBe(flags.forceIPv4);
    expect(result.config.forceIPv6).toBe(flags.forceIPv6);
  });

  it('loads persisted credentials and uses the first alias identity file for key auth', async () => {
    const readFiles: string[] = [];
    const result = await resolveSshConnectConfig(
      {
        kind: 'persisted',
        row: row({
          authType: 'key',
          host: 'dev.internal',
          username: 'deploy',
          port: 2222,
          privateKeyPath: null,
          metadata: { sshConfigAlias: 'corp-dev' },
        }),
      },
      deps({
        readFile: async (path) => {
          readFiles.push(path);
          return 'KEY DATA';
        },
        getPassphrase: async (id) => secret(`passphrase-for-${id}`),
        resolveSshConfig: async () =>
          resolvedConfig({
            hostname: 'dev.internal',
            user: 'deploy',
            port: 2222,
            identityFile: ['~/.ssh/corp_ed25519', '~/.ssh/fallback'],
            identityAgent: undefined,
            identityAgentDisabled: false,
            identitiesOnly: true,
            proxyCommand: undefined,
            proxyJump: undefined,
            forwardAgent: false,
          }),
      })
    );

    expect(readFiles).toEqual([expect.stringContaining('/.ssh/corp_ed25519')]);
    expect(result.config).toMatchObject({
      host: 'dev.internal',
      port: 2222,
      username: 'deploy',
      privateKey: 'KEY DATA',
      passphrase: 'passphrase-for-ssh-1',
    });
  });

  it('treats a blank stored private key path as absent for alias-backed key auth', async () => {
    const readFiles: string[] = [];
    const result = await resolveSshConnectConfig(
      {
        kind: 'persisted',
        row: row({
          authType: 'key',
          privateKeyPath: '',
          metadata: { sshConfigAlias: 'corp-dev' },
        }),
      },
      deps({
        readFile: async (path) => {
          readFiles.push(path);
          return 'ALIAS KEY';
        },
        resolveSshConfig: async () =>
          resolvedConfig({
            hostname: 'dev.internal',
            user: 'deploy',
            port: 2222,
            identityFile: ['~/.ssh/corp_ed25519'],
            identityAgent: undefined,
            identityAgentDisabled: false,
            identitiesOnly: true,
            proxyCommand: undefined,
            proxyJump: undefined,
            forwardAgent: false,
          }),
      })
    );

    expect(readFiles).toEqual([expect.stringContaining('/.ssh/corp_ed25519')]);
    expect(result.config.privateKey).toBe('ALIAS KEY');
  });
});
