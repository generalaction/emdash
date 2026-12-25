import { isGitHubRateLimited } from '../../../integrations/impl/github/error';
import { isAbortError, isNetworkError } from '../../helpers/errors';
import type { PullRequestAuthError, PullRequestError } from '../../schemas';
import type { PullRequestOperationErrorType } from '../../types';

const integrationId = 'github';

function authRequiredHint(host: string): string {
  return host === 'github.com'
    ? 'Connect GitHub from account settings.'
    : `Run: gh auth login --hostname ${host}`;
}

export function mapGitHubAuthError(error: PullRequestAuthError): PullRequestError {
  switch (error.type) {
    case 'auth_required':
      return {
        type: 'auth_required',
        integrationId,
        host: error.host,
        hint: error.hint ?? authRequiredHint(error.host),
      };
    case 'account_not_found':
      return {
        type: 'account_not_found',
        integrationId,
        host: error.host,
        accountId: error.accountId,
        message: error.message,
      };
    case 'account_host_mismatch':
      return {
        type: 'account_host_mismatch',
        integrationId,
        host: error.host,
        accountId: error.accountId,
        accountHost: error.accountHost,
        message: error.message,
      };
    case 'token_missing':
      return {
        type: 'token_missing',
        integrationId,
        host: error.host,
        accountId: error.accountId,
        message: error.message,
      };
    // Fail closed (spec: github-git-settings §8): an unresolvable identity skips
    // the operation with a surfaced status — never a fallback identity.
    case 'account_unresolvable':
      return { type: 'account_not_found', integrationId, message: error.message };
    // Explicit "no account" is intent, not an error (§7 reporting matrix); the
    // renderer shows the quiet disabled state, this status only records that
    // the sync did not run.
    case 'integration_disabled':
      return { type: 'integration_disabled', integrationId, message: error.message };
  }
}

export function mapApiError(
  error: unknown,
  fallback: string,
  host: string,
  nameWithOwner?: string,
  operationType: PullRequestOperationErrorType = 'sync_failed'
): PullRequestError {
  if (isAbortError(error)) return { type: operationType, message: 'Operation cancelled' };
  const status = readStatus(error);
  const message = error instanceof Error ? error.message : fallback;
  if (status === 401) {
    return { type: 'auth_required', integrationId, host, hint: authRequiredHint(host) };
  }
  if (status === 404) {
    return {
      type: 'not_found_or_no_access',
      host,
      message: nameWithOwner
        ? `Repository ${nameWithOwner} was not found or is not accessible`
        : message,
    };
  }
  // GraphQL reports an exhausted rate limit as HTTP 200 with a typed error.
  const graphQlRateLimited = readGraphQlErrors(error).some((item) => item.type === 'RATE_LIMITED');
  if (status === 429 || (status !== 403 && graphQlRateLimited)) {
    return { type: 'rate_limited', host, message };
  }
  if (status === 403) {
    const headers = readHeaders(error);
    const ssoHeader = readHeader(headers, 'x-github-sso');
    const ssoUrl = ssoHeader?.match(/url=([^;,\s]+)/)?.[1];
    if (ssoUrl) return { type: 'sso_required', integrationId, host, message, ssoUrl };
    if (isGitHubRateLimited(status, headers, message) || graphQlRateLimited) {
      const resetAt = readHeader(headers, 'x-ratelimit-reset');
      const resetTimestamp = Number(resetAt);
      return {
        type: 'rate_limited',
        host,
        message,
        resetAt: Number.isFinite(resetTimestamp)
          ? new Date(resetTimestamp * 1_000).toISOString()
          : undefined,
      };
    }
    return { type: 'forbidden', host, message };
  }
  if (isNetworkError(error)) return { type: 'host_unreachable', host, reason: message };
  return { type: operationType, message: message || fallback };
}

/**
 * GitHub answers a query for a deleted or nonexistent PR with HTTP 200 and a `NOT_FOUND` error at
 * `repository.pullRequest`. Any other path or type says nothing about whether that PR exists.
 */
export function isPullRequestNotFound(error: unknown): boolean {
  const errors = readGraphQlErrors(error);
  return (
    errors.length > 0 &&
    errors.every(
      ({ type, path }) =>
        type === 'NOT_FOUND' &&
        Array.isArray(path) &&
        path.length === 2 &&
        path[0] === 'repository' &&
        path[1] === 'pullRequest'
    )
  );
}

function readGraphQlErrors(error: unknown): { type?: unknown; path?: unknown }[] {
  if (typeof error !== 'object' || error === null || !('errors' in error)) return [];
  return Array.isArray(error.errors)
    ? error.errors.filter((item) => typeof item === 'object' && item !== null)
    : [];
}

function readStatus(error: unknown): number | undefined {
  return typeof error === 'object' && error !== null && 'status' in error
    ? Number((error as { status?: unknown }).status)
    : undefined;
}

function readHeaders(error: unknown): Record<string, string> {
  if (typeof error !== 'object' || error === null || !('response' in error)) return {};
  const headers = (error as { response?: { headers?: unknown } }).response?.headers;
  return headers && typeof headers === 'object' ? (headers as Record<string, string>) : {};
}

function readHeader(headers: Record<string, string>, key: string): string | undefined {
  return headers[key];
}
