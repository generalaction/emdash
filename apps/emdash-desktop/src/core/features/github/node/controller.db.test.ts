import { err, ok } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { openRegistryFixture, type RegistryFixture } from '@tooling/utils/provider-accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectGitHubAccount } from './accounts/github-auth-connection';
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
          ok([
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
          ]),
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
