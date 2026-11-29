import {
  defineRepositoryPlugin,
  registerRepositoryPluginBehavior,
  type RepositoryHostProbeResult,
  type RepositoryPluginProvider,
} from '@emdash/plugins/repository';
import { err, ok } from '@emdash/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RepositoryRouter } from './repository-router';

const logWarn = vi.hoisted(() => vi.fn());

vi.mock('@emdash/shared/logger', () => ({
  log: {
    warn: logWarn,
    child: vi.fn(() => ({})),
  },
}));

function plugin(
  integrationId: string,
  options: {
    knownHosts?: string[];
    probe?: (hostname: string) => Promise<RepositoryHostProbeResult>;
  } = {}
): RepositoryPluginProvider {
  const definition = defineRepositoryPlugin(
    { integrationId },
    { repository: { knownHosts: options.knownHosts ?? [] } },
    {}
  );
  return registerRepositoryPluginBehavior(definition, {
    repository: {
      listOwners: async () => ok([]),
      createRepository: async () => err({ type: 'generic', message: 'unused' }),
      deleteRepository: async () => ok(),
      ...(options.probe ? { probeHost: (_host, hostname) => options.probe!(hostname) } : {}),
    },
  });
}

describe('RepositoryRouter', () => {
  const accounts = new Map<string, Array<{ host?: string }>>();
  const listAccounts = vi.fn(async (integrationId: string) => accounts.get(integrationId) ?? []);

  beforeEach(() => {
    accounts.clear();
    listAccounts.mockClear();
    logWarn.mockClear();
    listAccounts.mockImplementation(
      async (integrationId: string) => accounts.get(integrationId) ?? []
    );
  });

  function router(plugins: RepositoryPluginProvider[], now = () => 0) {
    return new RepositoryRouter({ plugins: () => plugins, listAccounts, now });
  }

  it('routes a declared host without listing accounts or probing', async () => {
    const probe = vi.fn(async (_hostname: string): Promise<RepositoryHostProbeResult> => ok());
    const result = await router([plugin('github', { knownHosts: ['github.com'], probe })]).route(
      'git@github.com:emdash/emdash.git'
    );
    expect(result).toEqual(
      ok({
        integrationId: 'github',
        repository: expect.objectContaining({
          host: 'github.com',
          repositoryUrl: 'https://github.com/emdash/emdash',
        }),
      })
    );
    expect(listAccounts).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
  });

  it.each(['git@gitlab.com:group/sub/project.git', 'https://gitlab.com/group/sub/project.git'])(
    'routes a GitLab remote with nested groups: %s',
    async (remote) => {
      expect(
        await router([
          plugin('github', { knownHosts: ['github.com'] }),
          plugin('gitlab', { knownHosts: ['gitlab.com'] }),
        ]).route(remote)
      ).toMatchObject({
        success: true,
        data: {
          integrationId: 'gitlab',
          repository: {
            host: 'gitlab.com',
            owner: 'group/sub',
            nameWithOwner: 'group/sub/project',
          },
        },
      });
      expect(listAccounts).not.toHaveBeenCalled();
    }
  );

  it.each([
    'git@gitlab.example.com:acme/platform/project.git',
    'https://gitlab.example.com/acme/platform/project.git',
  ])('routes a self-hosted GitLab remote with a connected account: %s', async (remote) => {
    accounts.set('gitlab', [{ host: 'gitlab.example.com' }]);
    expect(
      await router([
        plugin('github', { knownHosts: ['github.com'] }),
        plugin('gitlab', { knownHosts: ['gitlab.com'] }),
      ]).route(remote)
    ).toMatchObject({
      success: true,
      data: { integrationId: 'gitlab', repository: { owner: 'acme/platform' } },
    });
  });

  it('routes to the integration with a connected account on the host, keeping nested groups', async () => {
    accounts.set('gitlab', [{ host: 'gitlab.com' }]);
    const result = await router([
      plugin('github', { knownHosts: ['github.com'] }),
      plugin('gitlab'),
    ]).route('https://gitlab.com/group/sub/project.git');
    expect(result).toEqual(
      ok({
        integrationId: 'gitlab',
        repository: expect.objectContaining({
          host: 'gitlab.com',
          nameWithOwner: 'group/sub/project',
        }),
      })
    );
  });

  it('still requires the probe to pass for an account-matched host that can be probed', async () => {
    accounts.set('github', [{ host: 'ghe.example.com' }]);
    const probe = vi.fn(async (hostname: string): Promise<RepositoryHostProbeResult> =>
      err({ type: 'host_unreachable' as const, host: hostname, message: 'ENOTFOUND' })
    );
    expect(
      await router([plugin('github', { knownHosts: ['github.com'], probe })]).route(
        'https://ghe.example.com/acme/repo'
      )
    ).toEqual(err({ type: 'host_unreachable', host: 'ghe.example.com', reason: 'ENOTFOUND' }));
  });

  it('reports a host that two connected integrations claim as ambiguous', async () => {
    accounts.set('a', [{ host: 'git.example.com' }]);
    accounts.set('b', [{ host: 'GIT.example.com' }]);
    expect(await router([plugin('a'), plugin('b')]).route('https://git.example.com/x/y')).toEqual(
      err({ type: 'ambiguous_host', host: 'git.example.com', integrationIds: ['a', 'b'] })
    );
  });

  it('fails closed when one integration cannot list its accounts', async () => {
    accounts.set('forgejo', [{ host: 'git.example.com' }]);
    listAccounts.mockImplementation(async (integrationId: string) => {
      if (integrationId === 'gitlab') throw new Error('malformed stored connection');
      return accounts.get(integrationId) ?? [];
    });
    expect(
      await router([plugin('gitlab', { knownHosts: ['gitlab.com'] }), plugin('forgejo')]).route(
        'https://git.example.com/team/repo'
      )
    ).toEqual(
      err({
        type: 'account_lookup_failed',
        host: 'git.example.com',
        integrationIds: ['gitlab'],
      })
    );
    expect(logWarn).toHaveBeenCalledOnce();
    expect(logWarn.mock.calls[0]).toEqual([
      'RepositoryRouter: failed to list accounts',
      { integrationId: 'gitlab', errorName: 'Error' },
    ]);
    expect(logWarn.mock.calls[0]?.[1]).not.toHaveProperty('error');
    expect(logWarn.mock.calls[0]?.[1]).not.toHaveProperty('message');
  });

  it('handles a synchronous account-listing throw and does not probe the host', async () => {
    const probe = vi.fn(async (_hostname: string): Promise<RepositoryHostProbeResult> => ok());
    listAccounts.mockImplementation((integrationId: string) => {
      if (integrationId === 'gitlab') throw new Error('malformed stored connection');
      return Promise.resolve([]);
    });
    expect(
      await router([plugin('gitlab'), plugin('github', { probe })]).route(
        'https://git.example.com/team/repo'
      )
    ).toEqual(
      err({
        type: 'account_lookup_failed',
        host: 'git.example.com',
        integrationIds: ['gitlab'],
      })
    );
    expect(probe).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalledOnce();
    expect(logWarn.mock.calls[0]).toEqual([
      'RepositoryRouter: failed to list accounts',
      { integrationId: 'gitlab', errorName: 'Error' },
    ]);
    expect(logWarn.mock.calls[0]?.[1]).not.toHaveProperty('error');
    expect(logWarn.mock.calls[0]?.[1]).not.toHaveProperty('message');
  });

  it('does not route a failed provider custom host to a GitHub probe', async () => {
    const probe = vi.fn(async (_hostname: string): Promise<RepositoryHostProbeResult> => ok());
    listAccounts.mockImplementation(async (integrationId: string) => {
      if (integrationId === 'gitlab') throw new Error('malformed stored connection');
      return [];
    });
    expect(
      await router([plugin('gitlab'), plugin('github', { probe })]).route(
        'https://git.example.com/team/repo'
      )
    ).toEqual(
      err({
        type: 'account_lookup_failed',
        host: 'git.example.com',
        integrationIds: ['gitlab'],
      })
    );
    expect(probe).not.toHaveBeenCalled();
  });

  it('does not resolve ambiguity when another provider account lookup fails', async () => {
    accounts.set('github', [{ host: 'git.example.com' }]);
    listAccounts.mockImplementation(async (integrationId: string) => {
      if (integrationId === 'gitlab') throw new Error('malformed stored connection');
      return accounts.get(integrationId) ?? [];
    });
    expect(
      await router([plugin('gitlab'), plugin('github')]).route('https://git.example.com/team/repo')
    ).toEqual(
      err({
        type: 'account_lookup_failed',
        host: 'git.example.com',
        integrationIds: ['gitlab'],
      })
    );
  });

  it('probes unclaimed hosts, so unconnected GitHub Enterprise still routes', async () => {
    const probe = vi.fn(async (_hostname: string): Promise<RepositoryHostProbeResult> => ok());
    expect(
      await router([plugin('github', { knownHosts: ['github.com'], probe })]).route(
        'https://ghe.example.com/acme/repo'
      )
    ).toMatchObject({ success: true, data: { integrationId: 'github' } });
    expect(probe).toHaveBeenCalledWith('ghe.example.com');
  });

  it('errors instead of defaulting when no integration claims the host', async () => {
    const probe = vi.fn(async (hostname: string) =>
      err({ type: 'unsupported_host' as const, host: hostname, message: 'not GitHub' })
    );
    expect(
      await router([
        plugin('github', { knownHosts: ['github.com'], probe }),
        plugin('gitlab', { knownHosts: ['gitlab.com'] }),
      ]).route('https://git.example.com/acme/repo')
    ).toEqual(err({ type: 'no_integration_for_host', host: 'git.example.com' }));
  });

  it('reports an inconclusive probe rather than claiming no integration', async () => {
    const probe = vi.fn(async (hostname: string) =>
      err({ type: 'host_unreachable' as const, host: hostname, message: 'ENOTFOUND' })
    );
    expect(
      await router([plugin('github', { probe })]).route('https://ghe.example.com/acme/repo')
    ).toEqual(err({ type: 'host_unreachable', host: 'ghe.example.com', reason: 'ENOTFOUND' }));
  });

  it('rejects remotes that are not repository URLs', async () => {
    expect(await router([plugin('github')]).route('not a url')).toEqual(
      err({ type: 'invalid_remote' })
    );
  });

  it('caches probe results, expiring negative verdicts sooner', async () => {
    let now = 0;
    const probe = vi.fn(async (hostname: string) =>
      err({ type: 'unsupported_host' as const, host: hostname, message: 'no' })
    );
    const subject = router([plugin('github', { probe })], () => now);
    await subject.route('https://git.example.com/a/b');
    await subject.route('https://git.example.com/a/c');
    expect(probe).toHaveBeenCalledTimes(1);
    now = 2 * 60 * 1000 + 1;
    await subject.route('https://git.example.com/a/b');
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
