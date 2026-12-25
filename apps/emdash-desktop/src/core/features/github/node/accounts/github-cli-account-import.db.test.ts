import type { Result } from '@emdash/shared';
import { openRegistryFixture, type RegistryFixture } from '@tooling/utils/provider-accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '@core/primitives/command-runner/api/command-runner';
import type { GitHubUser } from '@core/primitives/github/api';
import { GITHUB_PROVIDER_ID, connectGitHubAccount } from './github-auth-connection';
import { GitHubCliAccountImportService } from './github-cli-account-import';

function makeGitHubUser(id: number, login: string): GitHubUser {
  return {
    id,
    login,
    name: login,
    email: '',
    avatar_url: `https://avatars.githubusercontent.com/u/${id}`,
  };
}

function makeExec(stdout: string): CommandRunner {
  return vi.fn().mockResolvedValue({ stdout, stderr: '' });
}

function unwrap<T, E>(result: Result<T, E>): T {
  if (!result.success) throw new Error(`Expected ok result, got ${JSON.stringify(result.error)}`);
  return result.data;
}

describe('GitHubCliAccountImportService', () => {
  let fixture: RegistryFixture;
  let usersByToken: Map<string, GitHubUser>;
  let getAuthenticatedUser: ReturnType<
    typeof vi.fn<(token: string, host?: string) => Promise<GitHubUser | null>>
  >;

  beforeEach(async () => {
    fixture = await openRegistryFixture('empty');
    usersByToken = new Map([
      ['gho_monalisa', makeGitHubUser(42, 'monalisa')],
      ['gho_octocat', makeGitHubUser(84, 'octocat')],
      ['ghes_enterprise', makeGitHubUser(168, 'enterprise')],
    ]);
    getAuthenticatedUser = vi.fn<(token: string, host?: string) => Promise<GitHubUser | null>>(
      async (token: string) => usersByToken.get(token) ?? null
    );
  });

  afterEach(() => {
    fixture?.close();
  });

  function makeService(stdout: string) {
    return new GitHubCliAccountImportService(fixture.connections, makeExec(stdout), {
      getAuthenticatedUser,
    });
  }

  it('imports every GitHub.com account reported by GitHub CLI as linked accounts', async () => {
    const service = makeService(
      JSON.stringify({
        hosts: {
          'github.com': [
            {
              state: 'success',
              active: true,
              host: 'github.com',
              login: 'monalisa',
              token: 'gho_monalisa',
            },
            {
              state: 'success',
              active: false,
              host: 'github.com',
              login: 'octocat',
              token: 'gho_octocat',
            },
          ],
        },
      })
    );

    const imported = unwrap(await service.importAccounts()).accounts;

    expect(imported.map((account) => account.accountId)).toEqual([
      'github.com:42',
      'github.com:84',
    ]);
    await expect(fixture.registry.resolveSecret(GITHUB_PROVIDER_ID, 'github.com:42')).resolves.toBe(
      JSON.stringify({ accessToken: 'gho_monalisa', apiBaseUrl: 'https://api.github.com' })
    );
    await expect(fixture.registry.resolveSecret(GITHUB_PROVIDER_ID, 'github.com:84')).resolves.toBe(
      JSON.stringify({ accessToken: 'gho_octocat', apiBaseUrl: 'https://api.github.com' })
    );
    await expect(fixture.registry.getDefaultAccountId(GITHUB_PROVIDER_ID)).resolves.toBe(
      'github.com:42'
    );
  });

  it('bounds the GitHub CLI status call so startup cannot hang indefinitely', async () => {
    const exec = makeExec(JSON.stringify({ hosts: {} }));
    const service = new GitHubCliAccountImportService(fixture.connections, exec, {
      getAuthenticatedUser,
    });

    await service.importAccounts();

    expect(exec).toHaveBeenCalledWith('gh', ['auth', 'status', '--json', 'hosts', '--show-token'], {
      timeout: 5_000,
    });
  });

  it('keeps existing linked accounts that are no longer reported by GitHub CLI', async () => {
    await connectGitHubAccount(fixture.connections, {
      accessToken: 'gho_existing',
      credentialSource: 'cli',
      providerAccount: {
        providerId: 'github',
        providerAccountId: '168',
        host: 'github.com',
        login: 'hubot',
        avatarUrl: '',
      },
    });

    const service = makeService(
      JSON.stringify({
        hosts: {
          'github.com': [
            {
              state: 'success',
              active: true,
              host: 'github.com',
              login: 'monalisa',
              token: 'gho_monalisa',
            },
          ],
        },
      })
    );

    await service.importAccounts();

    await expect(fixture.registry.listAccounts(GITHUB_PROVIDER_ID)).resolves.toHaveLength(2);
    await expect(
      fixture.registry.resolveSecret(GITHUB_PROVIDER_ID, 'github.com:168')
    ).resolves.toBe(
      JSON.stringify({ accessToken: 'gho_existing', apiBaseUrl: 'https://api.github.com' })
    );
  });

  it('imports the accounts GitHub confirms and counts the others', async () => {
    usersByToken.delete('gho_octocat');
    const service = makeService(
      JSON.stringify({
        hosts: {
          'github.com': [
            {
              state: 'success',
              active: true,
              host: 'github.com',
              login: 'monalisa',
              token: 'gho_monalisa',
            },
            {
              state: 'success',
              active: false,
              host: 'github.com',
              login: 'octocat',
              token: 'gho_octocat',
            },
          ],
        },
      })
    );

    const { accounts, unverifiedCount } = unwrap(await service.importAccounts());

    expect(unverifiedCount).toBe(1);
    expect(accounts.map((account) => account.accountId)).toEqual(['github.com:42']);
    await expect(fixture.registry.listAccounts(GITHUB_PROVIDER_ID)).resolves.toHaveLength(1);
  });

  describe.each([
    ['an empty token', 'github.com', { state: 'success', login: 'octocat', token: ' ' }],
    ['a blank host', ' ', { state: 'success', login: 'octocat', token: 'gho_octocat' }],
  ])('with an account that has %s', (_name, host, unusable) => {
    it('imports the other accounts and counts it as unverified', async () => {
      const usable = { state: 'success', login: 'monalisa', token: 'gho_monalisa' };
      const hosts: Record<string, unknown[]> = { 'github.com': [usable] };
      hosts[host] = [...(hosts[host] ?? []), unusable];

      const { accounts, unverifiedCount } = unwrap(
        await makeService(JSON.stringify({ hosts })).importAccounts()
      );

      expect(accounts.map((account) => account.accountId)).toEqual(['github.com:42']);
      expect(unverifiedCount).toBe(1);
    });

    it('reports identity-lookup-failed when there are no others', async () => {
      const service = makeService(JSON.stringify({ hosts: { [host]: [unusable] } }));

      await expect(service.importAccounts()).resolves.toEqual({
        success: false,
        error: { type: 'identity-lookup-failed' },
      });
    });
  });

  it('imports GitHub Enterprise accounts reported by GitHub CLI', async () => {
    const service = makeService(
      JSON.stringify({
        hosts: {
          'ghe.example.com': [
            {
              state: 'success',
              active: true,
              host: 'ghe.example.com',
              login: 'enterprise',
              token: 'ghes_enterprise',
            },
          ],
        },
      })
    );

    const imported = unwrap(await service.importAccounts()).accounts;

    expect(imported.map((account) => account.accountId)).toEqual(['ghe.example.com:168']);
    expect(getAuthenticatedUser).toHaveBeenCalledWith('ghes_enterprise', 'ghe.example.com');
    await expect(
      fixture.registry.resolveSecret(GITHUB_PROVIDER_ID, 'ghe.example.com:168')
    ).resolves.toBe(
      JSON.stringify({
        accessToken: 'ghes_enterprise',
        apiBaseUrl: 'https://ghe.example.com/api/v3',
      })
    );
  });

  it('uses the CLI hosts map key as the authoritative account host', async () => {
    const service = makeService(
      JSON.stringify({
        hosts: {
          'ghe.example.com': [
            {
              state: 'success',
              active: true,
              host: 'github.com',
              login: 'enterprise',
              token: 'ghes_enterprise',
            },
          ],
        },
      })
    );

    const imported = unwrap(await service.importAccounts()).accounts;

    expect(imported.map((account) => account.accountId)).toEqual(['ghe.example.com:168']);
    expect(getAuthenticatedUser).toHaveBeenCalledWith('ghes_enterprise', 'ghe.example.com');
  });

  it('re-imports previously removed CLI accounts that are still logged in to gh', async () => {
    const { account } = await connectGitHubAccount(fixture.connections, {
      accessToken: 'gho_monalisa',
      credentialSource: 'cli',
      providerAccount: {
        providerId: 'github',
        providerAccountId: '42',
        host: 'github.com',
        login: 'monalisa',
        avatarUrl: '',
      },
    });
    await fixture.registry.removeAccount(GITHUB_PROVIDER_ID, account.accountId);
    const service = makeService(
      JSON.stringify({
        hosts: {
          'github.com': [
            {
              state: 'success',
              active: true,
              host: 'github.com',
              login: 'monalisa',
              token: 'gho_monalisa',
            },
          ],
        },
      })
    );

    expect(unwrap(await service.importAccounts()).accounts).toMatchObject([
      { accountId: 'github.com:42', credentialSource: 'cli' },
    ]);
    await expect(fixture.registry.listAccounts(GITHUB_PROVIDER_ID)).resolves.toHaveLength(1);
  });

  function makeFailingService(error: Error) {
    return new GitHubCliAccountImportService(
      fixture.connections,
      vi.fn().mockRejectedValue(error),
      { getAuthenticatedUser }
    );
  }

  it('reports gh-not-found when gh is missing', async () => {
    const service = makeFailingService(
      Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
    );

    await expect(service.importAccounts()).resolves.toMatchObject({
      success: false,
      error: { type: 'gh-not-found' },
    });
  });

  it('reports command-failed without the command output, which can hold tokens', async () => {
    const service = makeFailingService(
      Object.assign(new Error('Command failed: gh auth status'), {
        code: 1,
        stdout: 'gho_monalisa',
        stderr: 'unknown flag: --json',
      })
    );

    const result = await service.importAccounts();

    expect(result).toEqual({
      success: false,
      error: { type: 'command-failed', exitCode: 1, timedOut: false },
    });
  });

  it('reports identity-lookup-failed when GitHub confirms none of the accounts', async () => {
    getAuthenticatedUser.mockResolvedValue(null);
    const service = makeService(
      JSON.stringify({
        hosts: { 'github.com': [{ state: 'success', login: 'monalisa', token: 'gho_monalisa' }] },
      })
    );

    await expect(service.importAccounts()).resolves.toEqual({
      success: false,
      error: { type: 'identity-lookup-failed' },
    });
  });

  it('reports identity-lookup-failed when gh could not check its accounts', async () => {
    const service = makeService(
      JSON.stringify({ hosts: { 'github.com': [{ state: 'timeout', login: 'monalisa' }] } })
    );

    await expect(service.importAccounts()).resolves.toEqual({
      success: false,
      error: { type: 'identity-lookup-failed' },
    });
  });

  it('succeeds with no accounts when gh is not signed in', async () => {
    await expect(makeService('{}').importAccounts()).resolves.toEqual({
      success: true,
      data: { accounts: [], unverifiedCount: 0 },
    });
  });
});
