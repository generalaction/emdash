/**
 * Property test: a pull request is created on the API of the host its repository lives on.
 *
 * Law: for every repository on github.com or on a GitHub Enterprise host (with or without a
 * port, its API under a path prefix or not; https or ssh remote spelling, with or without
 * `.git`), `createPullRequest` resolves credentials for that repository, builds its Octokit
 * client for that host's API base URL, and calls `pulls.create` exactly once with that owner and
 * repository and the given head, base, title, body and draft flag. It never talks to another
 * host's API.
 *
 * Guards:
 * - 62853bbd98 fix(github): support GitHub Enterprise for PR creation (#1244): the request was
 *   pinned to github.com instead of the repository's own GitHub host.
 */
import { parseRepositoryRef } from '@emdash/core/primitives/repository/api';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { createStubLogger } from '@emdash/shared/testing';
import type { Octokit } from '@octokit/rest';
import fc from 'fast-check';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { GitHubPullRequestClient } from './client';

const scope = createScope({ label: 'github-create-pr-property' });
afterAll(async () => await scope.dispose());

const segment = fc
  .stringMatching(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,10}$/)
  .filter((s) => !s.endsWith('.git') && !s.endsWith('.'));

/** A GitHub host and the API base URL its accounts use. */
const host = fc.oneof(
  fc.constant({ host: 'github.com', apiBaseUrl: 'https://api.github.com' }),
  fc
    .tuple(
      fc.constantFrom('ghe.example.com', 'git.corp.internal', 'code.acme.io'),
      fc.constantFrom('', ':8443', ':3000'),
      fc.constantFrom('', '/github', '/scm/gh')
    )
    .map(([name, port, prefix]) => ({
      host: `${name}${port}`,
      apiBaseUrl: `https://${name}${port}${prefix}/api/v3`,
    }))
);

const target = fc
  .tuple(host, segment, segment, fc.constantFrom('https', 'ssh'), fc.constantFrom('', '.git'))
  .filter(([h, , , scheme]) => scheme === 'https' || !h.host.includes(':'))
  .map(([h, owner, repo, scheme, suffix]) => ({
    ...h,
    owner,
    repo,
    url:
      scheme === 'https'
        ? `https://${h.host}/${owner}/${repo}${suffix}`
        : `git@${h.host}:${owner}/${repo}${suffix}`,
  }));

describe('GitHubPullRequestClient.createPullRequest', () => {
  it('creates the pull request through the API of the repository host', async () => {
    await fc.assert(
      fc.asyncProperty(
        target,
        fc.record({ head: segment, base: segment, title: fc.string(), draft: fc.boolean() }),
        async (t, input) => {
          const create = vi.fn(async (_params: Record<string, unknown>) => ({
            data: { html_url: 'https://x/pr/1', number: 1 },
          }));
          const builtFor: string[] = [];
          const resolvedFor: string[] = [];
          const { logger } = createStubLogger();
          const client = new GitHubPullRequestClient(
            {
              log: logger,
              scope,
              // Like the desktop resolver: the account (and API base URL) of the repository's host.
              resolveCredentials: async (repositoryUrl: string) => {
                resolvedFor.push(repositoryUrl);
                const apiBaseUrl =
                  parseRepositoryRef(repositoryUrl)?.host === t.host
                    ? t.apiBaseUrl
                    : 'https://wrong-host.invalid/api/v3';
                return ok({ accountId: 'a', credentials: { accessToken: 't', apiBaseUrl } });
              },
            },
            {
              createOctokit: ({ baseUrl }) => {
                builtFor.push(baseUrl);
                return {
                  rest: { pulls: { create } },
                  graphql: vi.fn(),
                  paginate: vi.fn(),
                } as unknown as Octokit;
              },
            }
          );
          const result = await client.createPullRequest(
            { repositoryUrl: t.url, ...input, body: 'b' },
            new AbortController().signal
          );
          expect(result.success).toBe(true);
          expect(resolvedFor.map((u) => parseRepositoryRef(u)?.host)).toEqual([t.host]);
          expect(builtFor).toEqual([t.apiBaseUrl]);
          expect(create).toHaveBeenCalledTimes(1);
          expect(create.mock.calls[0]![0]).toMatchObject({
            owner: t.owner,
            repo: t.repo,
            head: input.head,
            base: input.base,
            title: input.title,
            body: 'b',
            draft: input.draft,
          });
        }
      )
    );
  });
});
