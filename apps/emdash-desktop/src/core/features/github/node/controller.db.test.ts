import { err, ok } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { openRegistryFixture, type RegistryFixture } from '@tooling/utils/provider-accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectGitHubAccount } from './accounts/github-auth-connection';
import { GitHubCliAccountImportService } from './accounts/github-cli-account-import';
import { createGithubOperations } from './controller';

describe('GitHub authentication shared connection lifecycle', () => {
  let fixture: RegistryFixture;
  const capture = vi.fn();
  const accountsChanged = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    fixture = await openRegistryFixture('empty', {
      telemetry: { capture },
      onAccountsChanged: accountsChanged,
    });
  });
  afterEach(() => fixture?.close());

  it('records one connection and inventory notification for CLI import', async () => {
    const logger = { error: vi.fn(), warn: vi.fn() } as unknown as Logger;
    const connections = fixture.connections;
    const user = { id: 42, login: 'ada', name: 'Ada', email: '', avatar_url: '' };
    const operations = createGithubOperations({
      cliAccountImporter: {
        importAccounts: async () =>
          ok({
            accounts: [
              (
                await connectGitHubAccount(connections, {
                  accessToken: 'test-token',
                  credentialSource: 'cli',
                  providerAccount: {
                    providerId: 'github',
                    providerAccountId: '42',
                    host: 'github.com',
                    login: user.login,
                    avatarUrl: user.avatar_url,
                  },
                })
              ).account,
            ],
            unverifiedCount: 0,
          }),
      },
      logger,
      repositoryService: {} as never,
    });

    const result = await operations.importCliAccounts();

    expect(result.success).toBe(true);
    expect(await fixture.registry.listAccounts('github')).toHaveLength(1);
    expect(capture).toHaveBeenCalledExactlyOnceWith('integration_connected', {
      provider: 'github',
    });
    expect(accountsChanged).toHaveBeenCalledExactlyOnceWith('github');
  });

  it('imports the accounts that work and says that another one was left out', async () => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const status = {
      hosts: {
        'github.com': [
          { state: 'success', login: 'ada', token: 'token-ada' },
          { state: 'success', login: 'bob', token: 'token-bob' },
        ],
      },
    };
    const operations = createGithubOperations({
      cliAccountImporter: new GitHubCliAccountImportService(
        fixture.connections,
        async () => ({ stdout: JSON.stringify(status), stderr: '' }),
        {
          getAuthenticatedUser: async (token) =>
            token === 'token-ada'
              ? { id: 42, login: 'ada', name: 'Ada', email: '', avatar_url: '' }
              : null,
        }
      ),
      logger: logger as unknown as Logger,
      repositoryService: {} as never,
    });

    await expect(operations.importCliAccounts()).resolves.toEqual({
      success: true,
      importedAccountIds: ['github.com:42'],
      warning: expect.stringContaining('1 GitHub CLI account could not be verified'),
    });
    expect(await fixture.registry.listAccounts('github')).toHaveLength(1);
  });

  it.each([
    [{ type: 'gh-not-found' }, 'GitHub CLI was not found'],
    [{ type: 'command-failed', exitCode: 1, timedOut: false }, 'Update GitHub CLI'],
    [{ type: 'command-failed', timedOut: true }, 'did not respond in time'],
    [{ type: 'identity-lookup-failed' }, 'could not be verified'],
  ] as const)('explains CLI import failure %o', async (failure, message) => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const operations = createGithubOperations({
      cliAccountImporter: { importAccounts: async () => err(failure) },
      logger: logger as unknown as Logger,
      repositoryService: {} as never,
    });

    await expect(operations.importCliAccounts()).resolves.toEqual({
      success: false,
      error: expect.stringContaining(message),
    });
    expect(logger.warn).toHaveBeenCalled();
  });
});
