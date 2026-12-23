import { err, ok } from '@emdash/shared';
import type { ConnectedIntegrationHostContext } from '../../../integrations/host';
import {
  createGitHubClient,
  readGitHubCredentials,
} from '../../../integrations/impl/github/client';
import { toGitHubIntegrationError } from '../../../integrations/impl/github/error';
import { resolveGitHubRepository } from '../../../integrations/impl/github/repo-resolver';
import { clampIssueLimit, normalizeSearchTerm } from '../../helpers/provider-inputs';
import { defineIssuesPlugin, registerIssuesPluginBehavior } from '../../plugin';
import type { IssueData, IssueListResult, IssueQueryOpts, IssueSearchOpts } from '../../types';
import { toIssueData } from './mapper';

const MAX_LIST_PAGES = 3;

export async function listIssues(
  host: ConnectedIntegrationHostContext,
  opts: IssueQueryOpts
): Promise<IssueListResult> {
  const parsedCredentials = readGitHubCredentials(host.credentials);
  if (!parsedCredentials.success) return err(parsedCredentials.error);

  const repository = resolveGitHubRepository(parsedCredentials.data, opts.repositoryUrl);
  if (!repository.success) return err(repository.error);

  const octokit = createGitHubClient(parsedCredentials.data);

  const limit = clampIssueLimit(opts.limit, 50, 100);
  const found: IssueData[] = [];

  try {
    // This endpoint also returns pull requests, and they count toward each page,
    // so read a few pages until enough issues are found.
    const pages = octokit.paginate.iterator(octokit.rest.issues.listForRepo, {
      owner: repository.data.owner,
      repo: repository.data.repo,
      state: 'open',
      per_page: limit,
      sort: 'updated',
      direction: 'desc',
    });

    let pageCount = 0;
    for await (const { data } of pages) {
      for (const issue of data) {
        if (issue.pull_request) continue;
        found.push(toIssueData(issue));
        if (found.length === limit) return ok(found);
      }
      if (++pageCount === MAX_LIST_PAGES) break;
    }

    return ok(found);
  } catch (error) {
    host.log.warn('GitHub listIssues failed', { error });
    return err(toGitHubIntegrationError(error, 'Unable to fetch GitHub issues.'));
  }
}

export async function searchIssues(
  host: ConnectedIntegrationHostContext,
  opts: IssueSearchOpts
): Promise<IssueListResult> {
  const term = normalizeSearchTerm(opts.searchTerm);
  if (!term) return ok([]);

  const parsedCredentials = readGitHubCredentials(host.credentials);
  if (!parsedCredentials.success) return err(parsedCredentials.error);

  const repository = resolveGitHubRepository(parsedCredentials.data, opts.repositoryUrl);
  if (!repository.success) return err(repository.error);

  const octokit = createGitHubClient(parsedCredentials.data);

  try {
    const { data } = await octokit.rest.search.issuesAndPullRequests({
      q: `${term} repo:${repository.data.slug} is:issue is:open`,
      per_page: clampIssueLimit(opts.limit, 20, 100),
      sort: 'updated',
      order: 'desc',
    });

    return ok(data.items.map(toIssueData));
  } catch (error) {
    host.log.warn('GitHub searchIssues failed', { error });
    return err(toGitHubIntegrationError(error, 'Unable to search GitHub issues.'));
  }
}

const plugin = defineIssuesPlugin(
  { integrationId: 'github' },
  { issues: { requiredInputs: ['repositoryUrl'] } },
  {}
);

export const provider = registerIssuesPluginBehavior(plugin, {
  issues: { listIssues, searchIssues },
});
