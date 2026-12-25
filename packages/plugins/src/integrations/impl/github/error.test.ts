import { describe, expect, it } from 'vitest';
import { toGitHubIntegrationError } from './error';

function httpError(status: number, headers: Record<string, string>) {
  return Object.assign(new Error(`HTTP ${status}`), { status, response: { headers } });
}

describe('toGitHubIntegrationError', () => {
  it('maps a secondary rate limit 403 to rate_limited', () => {
    expect(
      toGitHubIntegrationError(
        httpError(403, { 'retry-after': '60', 'x-ratelimit-remaining': '4999' })
      )
    ).toEqual({
      type: 'rate_limited',
      message: 'GitHub API rate limit exceeded. Please try again shortly.',
    });
  });
});
