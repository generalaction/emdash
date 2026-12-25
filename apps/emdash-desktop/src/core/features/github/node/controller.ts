import { Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import type { GitHubRepositoryService } from '@core/features/github/node/services/repo-service';
import type { GitHubImportCliAccountsResponse } from '@core/primitives/github/api';
import type {
  GitHubCliAccountImportService,
  GitHubCliImportError,
} from './accounts/github-cli-account-import';

function cliImportErrorMessage(error: GitHubCliImportError): string {
  switch (error.type) {
    case 'gh-not-found':
      return 'GitHub CLI was not found. Install gh, then restart Emdash.';
    case 'command-failed':
      return error.timedOut
        ? 'GitHub CLI did not respond in time. Try again.'
        : 'GitHub CLI could not list its accounts. Update GitHub CLI, then try again.';
    case 'identity-lookup-failed':
      return 'Your GitHub CLI accounts could not be verified with GitHub. Check your connection and run gh auth status.';
  }
}

export function createGithubOperations(dependencies: {
  cliAccountImporter: Pick<GitHubCliAccountImportService, 'importAccounts'>;
  logger: Logger;
  repositoryService: GitHubRepositoryService;
}) {
  const { cliAccountImporter, logger, repositoryService: repoService } = dependencies;
  return {
    importCliAccounts: (): Promise<GitHubImportCliAccountsResponse> =>
      Result.tryAsync<GitHubImportCliAccountsResponse>(async () => {
        const imported = await cliAccountImporter.importAccounts();
        if (!imported.success) {
          logger.warn('GitHub CLI account import failed', { error: imported.error });
          return { success: false, error: cliImportErrorMessage(imported.error) };
        }
        const { accounts, unverifiedCount } = imported.data;
        const importedAccountIds = [...new Set(accounts.map((account) => account.accountId))];
        if (unverifiedCount === 0) return { success: true, importedAccountIds };
        logger.warn('Some GitHub CLI accounts were not imported', { unverifiedCount });
        return {
          success: true,
          importedAccountIds,
          warning: `${unverifiedCount} GitHub CLI ${unverifiedCount === 1 ? 'account' : 'accounts'} could not be verified with GitHub. Check your connection and run gh auth status.`,
        };
      }).unwrapOrElse((error) => {
        logger.error('Failed to import GitHub CLI accounts', { error });
        return { success: false, error: 'Failed to import GitHub CLI accounts' };
      }),

    // -- Repositories --------------------------------------------------------

    getOwners: (
      accountId?: string
    ): Promise<
      | { success: true; owners: Awaited<ReturnType<typeof repoService.getOwners>> }
      | { success: false; error: string }
    > =>
      Result.tryAsync<
        | { success: true; owners: Awaited<ReturnType<typeof repoService.getOwners>> }
        | { success: false; error: string }
      >(async () => {
        const owners = await repoService.getOwners({ accountId });
        return { success: true, owners };
      }).unwrapOrElse((error) => {
        logger.error('Failed to get owners', { error });
        return { success: false, error: error.message ?? 'Failed to get owners' };
      }),

    createRepository: (params: {
      name: string;
      owner: string;
      description?: string;
      isPrivate?: boolean;
      visibility?: 'public' | 'private';
      accountId?: string | null;
      initializeWithReadme?: boolean;
    }): Promise<
      | {
          success: true;
          repoUrl: string;
          cloneUrl: string;
          nameWithOwner: string;
          defaultBranch: string;
        }
      | { success: false; error: string }
    > =>
      Result.tryAsync<
        | {
            success: true;
            repoUrl: string;
            cloneUrl: string;
            nameWithOwner: string;
            defaultBranch: string;
          }
        | { success: false; error: string }
      >(async () => {
        const isPrivate = params.isPrivate ?? params.visibility === 'private';
        const repoInfo = await repoService.createRepository({
          name: params.name,
          owner: params.owner,
          description: params.description,
          isPrivate,
          initializeWithReadme: params.initializeWithReadme,
          authContext: { accountId: params.accountId ?? undefined },
        });
        return {
          success: true,
          repoUrl: repoInfo.url,
          cloneUrl: repoInfo.cloneUrl,
          nameWithOwner: repoInfo.nameWithOwner,
          defaultBranch: repoInfo.defaultBranch,
        };
      }).unwrapOrElse((error) => {
        logger.error('Failed to create repository', { error });
        return { success: false, error: error.message ?? 'Failed to create repository' };
      }),

    deleteRepository: (params: {
      owner: string;
      name: string;
      accountId?: string | null;
    }): Promise<{ success: true } | { success: false; error: string }> =>
      Result.tryAsync<{ success: true } | { success: false; error: string }>(async () => {
        await repoService.deleteRepository(params.owner, params.name, {
          accountId: params.accountId ?? undefined,
        });
        return { success: true };
      }).unwrapOrElse((error) => {
        logger.error('Failed to delete repository', { error });
        return { success: false, error: error.message ?? 'Failed to delete repository' };
      }),
  };
}
