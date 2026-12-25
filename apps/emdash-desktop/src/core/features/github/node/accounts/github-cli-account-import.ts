import { normalizeRepositoryHost } from '@emdash/core/primitives/repository/api';
import { err, ok, type Result } from '@emdash/shared';
import type { IntegrationConnections } from '@core/features/integrations/api/node/integration-accounts';
import type { CommandRunner } from '@core/primitives/command-runner/api/command-runner';
import type { GitHubAccountSummary } from '@core/primitives/github/api';
import type { GitHubUser } from '@core/primitives/github/api';
import { connectGitHubAccount } from './github-auth-connection';

type GitHubIdentityClient = {
  getAuthenticatedUser(token: string, host?: string): Promise<GitHubUser | null>;
};

type GitHubCliAuthStatusEntry = {
  state?: unknown;
  host?: unknown;
  login?: unknown;
  token?: unknown;
};

type GitHubCliAuthStatus = {
  hosts?: unknown;
};

export type GitHubCliImportError =
  | { type: 'gh-not-found' }
  /** `gh` failed, for example because it is too old for `--json`, or did not answer in time. */
  | { type: 'command-failed'; exitCode?: number; timedOut: boolean }
  /** `gh` lists accounts, but GitHub confirmed none of them. */
  | { type: 'identity-lookup-failed' };

export type GitHubCliImport = {
  accounts: GitHubAccountSummary[];
  /** How many accounts `gh` lists that GitHub did not confirm; they are not imported. */
  unverifiedCount: number;
};

const GITHUB_CLI_AUTH_STATUS_TIMEOUT_MS = 5_000;

function parseCliStatus(raw: string): GitHubCliAuthStatus {
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function cliEntries(status: GitHubCliAuthStatus): GitHubCliAuthStatusEntry[] {
  if (typeof status.hosts !== 'object' || status.hosts === null) return [];
  const entries: GitHubCliAuthStatusEntry[] = [];
  for (const [host, rawHostEntries] of Object.entries(status.hosts)) {
    if (!Array.isArray(rawHostEntries)) continue;
    for (const rawEntry of rawHostEntries) {
      if (typeof rawEntry !== 'object' || rawEntry === null) continue;
      entries.push({ ...(rawEntry as GitHubCliAuthStatusEntry), host });
    }
  }
  return entries;
}

export class GitHubCliAccountImportService {
  constructor(
    private readonly connections: IntegrationConnections,
    private readonly exec: CommandRunner,
    private readonly identityClient: GitHubIdentityClient
  ) {}

  /** Succeeds without accounts when `gh` is not signed in. */
  async importAccounts(): Promise<Result<GitHubCliImport, GitHubCliImportError>> {
    const status = await this.readCliStatus();
    if (!status.success) return status;

    const accounts: GitHubAccountSummary[] = [];
    let unverifiedCount = 0;
    for (const entry of cliEntries(parseCliStatus(status.data))) {
      if (entry.state !== 'success') {
        unverifiedCount += 1;
        continue;
      }
      const token = typeof entry.token === 'string' ? entry.token.trim() : '';
      const host = typeof entry.host === 'string' ? normalizeRepositoryHost(entry.host) : '';
      if (!token || !host) {
        unverifiedCount += 1;
        continue;
      }

      const user = await this.identityClient.getAuthenticatedUser(token, host);
      if (!user) {
        unverifiedCount += 1;
        continue;
      }

      const { account } = await connectGitHubAccount(this.connections, {
        accessToken: token,
        credentialSource: 'cli',
        providerAccount: {
          providerId: 'github',
          providerAccountId: String(user.id),
          host,
          login: user.login,
          avatarUrl: user.avatar_url,
        },
      });
      accounts.push(account);
    }
    if (accounts.length === 0 && unverifiedCount > 0) {
      return err({ type: 'identity-lookup-failed' });
    }
    return ok({ accounts, unverifiedCount });
  }

  private async readCliStatus(): Promise<Result<string, GitHubCliImportError>> {
    try {
      const { stdout } = await this.exec(
        'gh',
        ['auth', 'status', '--json', 'hosts', '--show-token'],
        { timeout: GITHUB_CLI_AUTH_STATUS_TIMEOUT_MS }
      );
      return ok(stdout);
    } catch (error) {
      // The raw error carries the command output, which can hold tokens; never pass it on.
      const { code, killed } = error as { code?: unknown; killed?: unknown };
      if (code === 'ENOENT') return err({ type: 'gh-not-found' });
      return err({
        type: 'command-failed',
        ...(typeof code === 'number' ? { exitCode: code } : {}),
        timedOut: killed === true,
      });
    }
  }
}
