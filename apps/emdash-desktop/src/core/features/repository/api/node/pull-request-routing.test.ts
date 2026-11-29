import {
  defineRepositoryPlugin,
  registerRepositoryPluginBehavior,
  type RepositoryPluginProvider,
} from '@emdash/plugins/repository';
import { err, ok } from '@emdash/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectIntegrationAccountResolution } from '@core/features/integrations/api/node/project-integration-account-resolver';
import {
  pullRequestRepositoryUrls,
  resolvePullRequestAccount,
  resolvePullRequestIntegration,
} from './pull-request-routing';
import { RepositoryRouter, type RepositoryRouteResult } from './repository-router';

const logWarn = vi.hoisted(() => vi.fn());

vi.mock('@emdash/shared/logger', () => ({
  log: {
    warn: logWarn,
    child: vi.fn(() => ({})),
  },
}));

function repositoryPlugin(integrationId: string, knownHosts: string[]): RepositoryPluginProvider {
  const definition = defineRepositoryPlugin({ integrationId }, { repository: { knownHosts } }, {});
  return registerRepositoryPluginBehavior(definition, {
    repository: {
      listOwners: async () => ok([]),
      createRepository: async () => err({ type: 'generic', message: 'unused' }),
      deleteRepository: async () => ok(),
    },
  });
}

function routed(integrationId: string, repositoryUrl: string): RepositoryRouteResult {
  const ref = new URL(repositoryUrl);
  const [owner, repo] = ref.pathname.slice(1).split('/');
  return ok({
    integrationId,
    repository: { host: ref.host, owner, repo, nameWithOwner: `${owner}/${repo}`, repositoryUrl },
  });
}

describe('pullRequestRepositoryUrls', () => {
  beforeEach(() => {
    logWarn.mockClear();
  });

  it('keeps remotes routed to an integration with pull requests, de-duplicated', async () => {
    const route = vi.fn(async (url: string | null | undefined) => {
      if (url?.includes('github.com')) return routed('github', 'https://github.com/acme/app');
      if (url?.includes('gitlab.com')) return routed('gitlab', 'https://gitlab.com/acme/app');
      return err({ type: 'no_integration_for_host' as const, host: 'git.example.com' });
    });
    await expect(
      pullRequestRepositoryUrls(
        route,
        [
          'git@github.com:acme/app.git',
          'https://github.com/acme/app',
          'https://gitlab.com/acme/app',
          'https://git.example.com/acme/app',
        ],
        (integrationId) => integrationId === 'github'
      )
    ).resolves.toEqual(['https://github.com/acme/app']);
  });

  it('keeps fulfilled routes when another remote rejects', async () => {
    const route = vi.fn(async (url: string | null | undefined) => {
      if (url?.includes('github.com')) return routed('github', 'https://github.com/acme/app');
      throw new Error('route failed');
    });
    await expect(
      pullRequestRepositoryUrls(
        route,
        ['git@github.com:acme/app.git', 'https://git.example.com/acme/app'],
        (integrationId) => integrationId === 'github'
      )
    ).resolves.toEqual(['https://github.com/acme/app']);
    expect(logWarn).toHaveBeenCalledOnce();
    expect(logWarn.mock.calls[0]).toEqual([
      'PullRequest routing failed for remote',
      { errorName: 'Error' },
    ]);
    expect(logWarn.mock.calls[0]?.[1]).not.toHaveProperty('error');
    expect(logWarn.mock.calls[0]?.[1]).not.toHaveProperty('message');
  });

  it('keeps fulfilled routes when another remote throws synchronously', async () => {
    const route = vi.fn((url: string | null | undefined) => {
      if (url?.includes('github.com')) {
        return Promise.resolve(routed('github', 'https://github.com/acme/app'));
      }
      throw new Error('route failed');
    });
    await expect(
      pullRequestRepositoryUrls(
        route,
        ['https://github.com/acme/app.git', 'https://git.example.com/acme/app.git'],
        (integrationId) => integrationId === 'github'
      )
    ).resolves.toEqual(['https://github.com/acme/app']);
    expect(logWarn).toHaveBeenCalledOnce();
    expect(logWarn.mock.calls[0]).toEqual([
      'PullRequest routing failed for remote',
      { errorName: 'Error' },
    ]);
    expect(logWarn.mock.calls[0]?.[1]).not.toHaveProperty('error');
    expect(logWarn.mock.calls[0]?.[1]).not.toHaveProperty('message');
  });

  it('keeps a GitHub remote when a custom-host remote has an account lookup failure', async () => {
    const router = new RepositoryRouter({
      plugins: () => [
        repositoryPlugin('github', ['github.com']),
        repositoryPlugin('gitlab', ['gitlab.com']),
      ],
      listAccounts: async (integrationId) => {
        if (integrationId === 'gitlab') throw new Error('malformed stored connection');
        return [];
      },
    });

    await expect(
      pullRequestRepositoryUrls(
        router.route.bind(router),
        ['https://github.com/acme/app.git', 'https://git.example.com/acme/app.git'],
        (integrationId) => integrationId === 'github'
      )
    ).resolves.toEqual(['https://github.com/acme/app']);
  });
});

describe('resolvePullRequestIntegration', () => {
  it('returns the routed integration', async () => {
    await expect(
      resolvePullRequestIntegration(
        async () => routed('github', 'https://github.com/acme/app'),
        'https://github.com/acme/app'
      )
    ).resolves.toEqual(ok({ integrationId: 'github' }));
  });

  it.each(['host_unreachable', 'host_error'] as const)(
    'reports %s as an unreachable host, not an unsupported one',
    async (type) => {
      await expect(
        resolvePullRequestIntegration(
          async () => err({ type, host: 'ghe.example.com', reason: 'ETIMEDOUT' }),
          'https://ghe.example.com/acme/app'
        )
      ).resolves.toEqual(
        err({ type: 'host_unreachable', host: 'ghe.example.com', reason: 'ETIMEDOUT' })
      );
    }
  );

  it('reports an unclaimed host as unsupported', async () => {
    await expect(
      resolvePullRequestIntegration(
        async () => err({ type: 'no_integration_for_host', host: 'git.example.com' }),
        'https://git.example.com/acme/app'
      )
    ).resolves.toMatchObject(err({ type: 'unsupported_provider', host: 'git.example.com' }));
  });

  it('reports account lookup failures with the affected integrations', async () => {
    await expect(
      resolvePullRequestIntegration(
        async () =>
          err({
            type: 'account_lookup_failed',
            host: 'git.example.com',
            integrationIds: ['gitlab'],
          }),
        'https://git.example.com/acme/app'
      )
    ).resolves.toMatchObject({
      success: false,
      error: {
        type: 'account_lookup_failed',
        host: 'git.example.com',
        integrationIds: ['gitlab'],
      },
    });
  });
});

describe('resolvePullRequestAccount', () => {
  function resolution(
    value: { accountId: string } | null,
    provenance: string
  ): ProjectIntegrationAccountResolution {
    return {
      value,
      provenance: { kind: provenance },
    } as unknown as ProjectIntegrationAccountResolution;
  }

  it('resolves the project account for the given integration from the base remote', async () => {
    const resolveAccount = vi.fn(async () => resolution({ accountId: 'gh-1' }, 'inferred'));
    await expect(
      resolvePullRequestAccount(resolveAccount, 'project-1', 'github', 'GitHub')
    ).resolves.toEqual(ok({ accountId: 'gh-1' }));
    expect(resolveAccount).toHaveBeenCalledWith('project-1', 'github', { kind: 'project' });
  });

  it.each([
    ['set', 'disabled', 'GitHub is disabled for this project.'],
    [
      'unresolvable',
      'account_selection_failed',
      'The selected GitHub account is no longer connected.',
    ],
    [
      'broken-setting',
      'account_selection_failed',
      'The selected GitHub account is no longer connected.',
    ],
    ['inferred', 'unconfigured', 'No GitHub account is configured for this project.'],
  ])('maps %s provenance without an account to %s', async (provenance, type, message) => {
    await expect(
      resolvePullRequestAccount(
        async () => resolution(null, provenance),
        'project-1',
        'github',
        'GitHub'
      )
    ).resolves.toEqual(err({ type, message }));
  });
});
