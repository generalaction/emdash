import { parseRepositoryRef, repositoryUrlKey } from '@emdash/core/primitives/repository/api';
import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';

/** The key PRs are registered, stored and looked up under. Not a spelling to show or open. */
export function normalizeRepositoryUrl(repositoryUrl: string): string | null {
  return repositoryUrlKey(repositoryUrl);
}

const pullRequestUrlPattern = /^(.+)(\/(?:pull|-\/merge_requests)\/\d+)$/;

/** Splits a PR or MR URL into its repository URL and request path. */
function splitPullRequestUrl(url: string): { repositoryUrl: string; path: string } | null {
  const match = pullRequestUrlPattern.exec(url);
  return match ? { repositoryUrl: match[1], path: match[2] } : null;
}

/** The store key for a PR URL in any spelling, such as a breadcrumb an older version recorded. */
export function normalizePullRequestUrl(url: string): string {
  const parts = splitPullRequestUrl(url);
  const repositoryUrl = parts && normalizeRepositoryUrl(parts.repositoryUrl);
  return repositoryUrl ? `${repositoryUrl}${parts.path}` : url;
}

/** The provider page to open or copy. `url` is a lookup key and may not be reachable. */
export function pullRequestWebUrl(pullRequest: Pick<PullRequest, 'url' | 'webUrl'>): string {
  return pullRequest.webUrl ?? pullRequest.url;
}

const ghPrMergeRefPattern = /^refs\/pull\/(\d+)\/head$/;
const gitLabMrMergeRefPattern = /^refs\/merge-requests\/(\d+)\/head$/;

/**
 * Recognizes GitHub PR and GitLab MR head refs as implicit request breadcrumbs.
 * The base remote supplies the repository URL; ordinary branch refs return null.
 */
export function recognizePullRequestUrl(
  upstream: { mergeRef: string; remoteUrl: string | null } | null
): string | null {
  if (!upstream?.remoteUrl) return null;
  const gitLabMatch = gitLabMrMergeRefPattern.exec(upstream.mergeRef);
  const match = gitLabMatch ?? ghPrMergeRefPattern.exec(upstream.mergeRef);
  if (!match) return null;
  const repositoryUrl = normalizeRepositoryUrl(upstream.remoteUrl);
  if (!repositoryUrl) return null;
  return gitLabMatch
    ? `${repositoryUrl}/-/merge_requests/${match[1]}`
    : `${repositoryUrl}/pull/${match[1]}`;
}

export function selectCurrentPr(pullRequests: readonly PullRequest[]): PullRequest | undefined {
  const open = pullRequests.find((pullRequest) => pullRequest.status === 'open');
  if (open) return open;
  return pullRequests.reduce<PullRequest | undefined>(
    (latest, pullRequest) =>
      !latest || pullRequest.createdAt > latest.createdAt ? pullRequest : latest,
    undefined
  );
}

export function isForkPr(
  pullRequest: Pick<PullRequest, 'headRepositoryUrl' | 'repositoryUrl'>
): boolean {
  return pullRequest.headRepositoryUrl !== pullRequest.repositoryUrl;
}

/**
 * Owner names to show for a PR. Its repository URLs are case-folded keys, so take the provider's
 * spelling from the web URL and, for a personal fork, from the author.
 */
export function pullRequestOwners(
  pullRequest: Pick<
    PullRequest,
    'url' | 'webUrl' | 'repositoryUrl' | 'headRepositoryUrl' | 'author'
  >
): { base?: string; head?: string } {
  const baseUrl = splitPullRequestUrl(pullRequestWebUrl(pullRequest))?.repositoryUrl;
  const base = parseRepositoryRef(baseUrl ?? pullRequest.repositoryUrl)?.owner;
  if (!isForkPr(pullRequest)) return { base, head: base };
  const author = pullRequest.author?.userName;
  const head = parseRepositoryRef(pullRequest.headRepositoryUrl)?.owner ?? author;
  return { base, head: head?.toLowerCase() === author?.toLowerCase() ? author : head };
}

export function getPrNumber(pullRequest: { identifier: string | null }): number | null {
  if (!pullRequest.identifier) return null;
  const number = Number.parseInt(pullRequest.identifier.replace(/^[#!]/, ''), 10);
  return Number.isNaN(number) ? null : number;
}
