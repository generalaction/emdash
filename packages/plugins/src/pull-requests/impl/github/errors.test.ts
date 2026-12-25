import { describe, expect, it } from 'vitest';
import { isAbortError } from '../../helpers/errors';
import { mapApiError, mapGitHubAuthError } from './errors';

function httpError(status: number, headers: Record<string, string> = {}, message?: string) {
  return Object.assign(new Error(message ?? `HTTP ${status}`), { status, response: { headers } });
}

describe('mapApiError', () => {
  it('recognizes AbortError instances from Error and DOMException', () => {
    expect(isAbortError(Object.assign(new Error('cancelled'), { name: 'AbortError' }))).toBe(true);
    expect(isAbortError(new DOMException('cancelled', 'AbortError'))).toBe(true);
    expect(isAbortError(new Error('other'))).toBe(false);
  });

  it('maps 401 to auth_required with a host-specific hint', () => {
    expect(mapApiError(httpError(401), 'fallback', 'github.com')).toEqual({
      type: 'auth_required',
      integrationId: 'github',
      host: 'github.com',
      hint: 'Connect GitHub from account settings.',
    });
    expect(mapApiError(httpError(401), 'fallback', 'ghe.example.com')).toEqual({
      type: 'auth_required',
      integrationId: 'github',
      host: 'ghe.example.com',
      hint: 'Run: gh auth login --hostname ghe.example.com',
    });
  });

  it('maps 404 to not_found_or_no_access naming the repository', () => {
    expect(mapApiError(httpError(404), 'fallback', 'github.com', 'acme/repo')).toEqual({
      type: 'not_found_or_no_access',
      host: 'github.com',
      message: 'Repository acme/repo was not found or is not accessible',
    });
  });

  it('maps 403 with an exhausted quota to rate_limited', () => {
    expect(
      mapApiError(
        httpError(403, { 'x-ratelimit-reset': '100', 'x-ratelimit-remaining': '0' }),
        'fallback',
        'github.com'
      )
    ).toEqual({
      type: 'rate_limited',
      host: 'github.com',
      message: 'HTTP 403',
      resetAt: new Date(100_000).toISOString(),
    });
  });

  it('maps 403 with an SSO header to sso_required', () => {
    expect(
      mapApiError(
        httpError(403, { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso' }),
        'fallback',
        'github.com'
      )
    ).toEqual({
      type: 'sso_required',
      integrationId: 'github',
      host: 'github.com',
      message: 'HTTP 403',
      ssoUrl: 'https://github.com/orgs/acme/sso',
    });
  });

  it('checks SSO before an exhausted rate limit', () => {
    expect(
      mapApiError(
        httpError(403, {
          'x-github-sso': 'required; url=https://github.com/orgs/acme/sso',
          'x-ratelimit-remaining': '0',
          'retry-after': '60',
        }),
        'fallback',
        'github.com'
      )
    ).toEqual({
      type: 'sso_required',
      integrationId: 'github',
      host: 'github.com',
      message: 'HTTP 403',
      ssoUrl: 'https://github.com/orgs/acme/sso',
    });
  });

  it('checks SSO before a typed GraphQL rate-limit error', () => {
    const error = Object.assign(
      httpError(403, { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso' }),
      { errors: [{ type: 'RATE_LIMITED', message: 'secondary rate limit' }] }
    );

    expect(mapApiError(error, 'fallback', 'github.com')).toEqual({
      type: 'sso_required',
      integrationId: 'github',
      host: 'github.com',
      message: 'HTTP 403',
      ssoUrl: 'https://github.com/orgs/acme/sso',
    });
  });

  it('maps a 403 with a reset header but quota left to forbidden', () => {
    expect(
      mapApiError(
        httpError(403, { 'x-ratelimit-reset': '100', 'x-ratelimit-remaining': '4999' }),
        'fallback',
        'github.com'
      )
    ).toEqual({ type: 'forbidden', host: 'github.com', message: 'HTTP 403' });
  });

  it('maps an exhausted rate limit to rate_limited for HTTP 429 and typed GraphQL errors', () => {
    const graphQlError = Object.assign(new Error('API rate limit exceeded'), {
      errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
    });
    for (const error of [httpError(429), graphQlError]) {
      expect(mapApiError(error, 'fallback', 'github.com')).toEqual({
        type: 'rate_limited',
        host: 'github.com',
        message: error.message,
      });
    }
  });

  it('recognizes a secondary rate limit from the error message', () => {
    expect(
      mapApiError(
        httpError(
          403,
          { 'x-ratelimit-remaining': '4999' },
          'You have exceeded a secondary rate limit.'
        ),
        'fallback',
        'github.com'
      )
    ).toEqual({
      type: 'rate_limited',
      host: 'github.com',
      message: 'You have exceeded a secondary rate limit.',
    });
  });

  it('maps any other 403 to forbidden', () => {
    expect(mapApiError(httpError(403), 'fallback', 'github.com')).toEqual({
      type: 'forbidden',
      host: 'github.com',
      message: 'HTTP 403',
    });
  });

  it('maps cause-wrapped ECONNRESET to host_unreachable', () => {
    expect(
      mapApiError(
        new Error('fetch failed', { cause: { code: 'ECONNRESET' } }),
        'fallback',
        'github.com'
      )
    ).toEqual({ type: 'host_unreachable', host: 'github.com', reason: 'fetch failed' });
  });
});

describe('mapGitHubAuthError', () => {
  it('keeps a desktop-supplied hint for auth_required', () => {
    expect(
      mapGitHubAuthError({
        type: 'auth_required',
        host: 'github.com',
        message: 'No account',
        hint: 'Connect a GitHub account from settings.',
      })
    ).toEqual({
      type: 'auth_required',
      integrationId: 'github',
      host: 'github.com',
      hint: 'Connect a GitHub account from settings.',
    });
  });

  it('maps an unresolvable identity to account_not_found', () => {
    expect(
      mapGitHubAuthError({
        type: 'account_unresolvable',
        host: 'github.com',
        message: 'No open project',
      })
    ).toEqual({ type: 'account_not_found', integrationId: 'github', message: 'No open project' });
  });
});
