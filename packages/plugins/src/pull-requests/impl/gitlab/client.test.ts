import { err, ok } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import type { RateGate } from '@emdash/shared/requests';
import { createStubLogger } from '@emdash/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationCredentials } from '../../../integrations/host';
import type { PullRequestAuthError } from '../../schemas';
import { GitLabPullRequestClient } from './client';

const url = 'https://gitlab.com/acme/platform/app';
const scopes: Scope[] = [];
afterEach(async () => {
  await Promise.all(scopes.splice(0).map((scope) => scope.dispose()));
});

const mr = {
  iid: 42,
  web_url: `${url}/-/merge_requests/42`,
  title: 'Draft: Feature',
  description: 'Description',
  state: 'opened',
  draft: true,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-02T00:00:00Z',
  source_branch: 'feature',
  target_branch: 'main',
  sha: 'head',
  diff_refs: { base_sha: 'base' },
  author: { id: 7, username: 'alice', name: 'Alice' },
  assignees: [{ id: 8, username: 'bob', name: 'Bob' }],
  labels: [{ name: 'bug', color: '#ff0000' }],
  head_pipeline: { id: 10, status: 'failed' },
};

function setup(
  responses: Record<string, { data: unknown; headers?: Record<string, string>; status?: number }>,
  authError?: PullRequestAuthError,
  gate?: RateGate,
  credentials: IntegrationCredentials = {
    instanceUrl: 'https://gitlab.com',
    apiToken: 'read-api-token',
  }
) {
  const scope = createScope({ label: 'gitlab-pr-test' });
  scopes.push(scope);
  const requests: URL[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const requestUrl = new URL(String(input));
    requests.push(requestUrl);
    const key = `${requestUrl.pathname}${requestUrl.search}`;
    const response =
      responses[`${_init?.method ?? 'GET'} ${key}`] ??
      responses[key] ??
      responses[requestUrl.pathname];
    if (!response) throw new Error(`Unexpected request ${key}`);
    return new Response(JSON.stringify(response.data), {
      status: response.status ?? 200,
      headers: response.headers,
    });
  });
  const { logger } = createStubLogger();
  const client = new GitLabPullRequestClient(
    {
      log: logger,
      scope,
      resolveCredentials: async () =>
        authError
          ? err(authError)
          : ok({
              accountId: 'account-1',
              credentials,
            }),
    },
    { fetch: fetcher as typeof fetch, createRateGate: gate ? () => gate : undefined }
  );
  return { client, requests, fetcher };
}

async function open(client: GitLabPullRequestClient) {
  const result = await client.openRepository(url, new AbortController().signal);
  if (!result.success) throw new Error(JSON.stringify(result.error));
  return result.data;
}

const project = { '/api/v4/projects/acme%2Fplatform%2Fapp': { data: { id: 99 } } };

function movedProject(location: string, status = 301) {
  return {
    '/api/v4/projects/acme%2Fplatform%2Fapp': { data: 'moved', status, headers: { location } },
  };
}

describe('GitLab pull request client', () => {
  it('maps fetch errors with a cause code to host_unreachable', async () => {
    const { client, fetcher } = setup(project);
    fetcher.mockRejectedValueOnce(
      new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    );

    const result = await client.openRepository(url, new AbortController().signal);

    expect(result).toEqual({
      success: false,
      error: {
        type: 'host_unreachable',
        host: 'gitlab.com',
        reason: 'fetch failed',
      },
    });
  });

  it.each([
    [
      'an access token',
      { instanceUrl: 'https://gitlab.com', apiToken: 'glpat' },
      { 'PRIVATE-TOKEN': 'glpat' },
    ],
    [
      'OAuth credentials',
      {
        instanceUrl: 'https://gitlab.com',
        accessToken: 'oauth-access',
        refreshToken: 'refresh',
        expiresAt: Date.now() + 3_600_000,
      },
      { Authorization: 'Bearer oauth-access' },
    ],
  ])('authenticates requests with %s', async (_kind, credentials, expected) => {
    const { client, fetcher } = setup(project, undefined, undefined, credentials);
    await open(client);
    const headers = (fetcher.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers).toMatchObject(expected);
    expect(Object.keys(headers)).toHaveLength(Object.keys(expected).length);
  });

  it('maps nested-project inventory and follows a pagination link', async () => {
    const first =
      '/api/v4/projects/99/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=100&with_labels_details=true';
    const next = '/api/v4/projects/99/merge_requests?cursor=next';
    const { client, requests } = setup({
      ...project,
      [first]: { data: [mr], headers: { link: `<https://gitlab.com${next}>; rel="next"` } },
      [next]: {
        data: [
          { ...mr, iid: 43, web_url: `${url}/-/merge_requests/43`, state: 'merged', draft: false },
        ],
      },
    });
    const repo = await open(client);
    const page = await repo.fetchOpenPage(null, new AbortController().signal);
    expect(page).toMatchObject({
      success: true,
      data: {
        data: {
          pageInfo: { hasNextPage: true, endCursor: 'projects/99/merge_requests?cursor=next' },
          prs: [
            {
              provider: 'gitlab',
              identifier: '!42',
              isDraft: true,
              author: { userId: 'gitlab.com:7' },
            },
          ],
        },
      },
    });
    if (!page.success) throw new Error('page failed');
    const second = await repo.fetchOpenPage(
      page.data.data.pageInfo.endCursor,
      new AbortController().signal
    );
    if (!second.success) throw new Error(JSON.stringify(second.error));
    expect(second).toMatchObject({
      success: true,
      data: { data: { prs: [{ status: 'merged' }], pageInfo: { hasNextPage: false } } },
    });
    expect(requests.some((request) => request.pathname.endsWith('/acme%2Fplatform%2Fapp'))).toBe(
      true
    );
  });

  it.each([403, 404])('keeps readable MRs when their source project returns %s', async (status) => {
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests': { data: [{ ...mr, source_project_id: 100 }] },
      '/api/v4/projects/99/merge_requests/42': { data: { ...mr, source_project_id: 100 } },
      '/api/v4/projects/99/merge_requests/42/approvals': { data: {} },
      '/api/v4/projects/99/merge_requests/42/commits': { data: [] },
      '/api/v4/projects/99/merge_requests/42/diffs': { data: [] },
      '/api/v4/projects/100': { data: {}, status },
    });
    const repo = await open(client);
    expect(await repo.fetchOpenPage(null, new AbortController().signal)).toMatchObject({
      success: true,
      data: { data: { prs: [{ headRepositoryUrl: '', identifier: '!42' }] } },
    });
    expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
      success: true,
      data: { data: { headRepositoryUrl: '', identifier: '!42' } },
    });
  });

  it('does not associate a deleted source project with the target repository', async () => {
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests': { data: [{ ...mr, source_project_id: null }] },
      '/api/v4/projects/99/merge_requests/42': { data: { ...mr, source_project_id: null } },
      '/api/v4/projects/99/merge_requests/42/approvals': { data: {} },
      '/api/v4/projects/99/merge_requests/42/commits': { data: [] },
      '/api/v4/projects/99/merge_requests/42/diffs': { data: [] },
    });
    const repo = await open(client);
    expect(await repo.fetchOpenPage(null, new AbortController().signal)).toMatchObject({
      success: true,
      data: { data: { prs: [{ headRepositoryUrl: '' }] } },
    });
    expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
      success: true,
      data: { data: { headRepositoryUrl: '' } },
    });
  });

  it('loads approvals, jobs, and discussions only on detail requests', async () => {
    const { client, requests } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests/42': {
        data: { ...mr, detailed_merge_status: 'requested_changes' },
      },
      '/api/v4/projects/99/merge_requests/42/commits': { data: [{ id: 'head' }] },
      '/api/v4/projects/99/merge_requests/42/diffs': {
        data: [{ diff: '@@ -1 +1 @@\n-old\n+new\n+extra' }],
      },
      '/api/v4/projects/99/merge_requests/42/approvals': {
        data: { approved: false, approvals_left: 1 },
      },
      '/api/v4/projects/99/pipelines/10/jobs': {
        data: [{ id: 123, name: 'build', status: 'failed', web_url: 'https://gitlab.com/job/123' }],
      },
      '/api/v4/projects/99/merge_requests/42/discussions': {
        data: [
          {
            id: 'thread',
            notes: [
              {
                id: 5,
                body: 'Please fix',
                author: mr.author,
                created_at: mr.created_at,
                updated_at: mr.updated_at,
                position: { new_path: 'src/app.ts', new_line: 3 },
                resolvable: true,
                resolved: false,
              },
            ],
          },
        ],
      },
    });
    const repo = await open(client);
    expect(requests).toHaveLength(1);
    expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
      success: true,
      data: {
        data: {
          reviewDecision: 'REVIEW_REQUIRED',
          mergeStateStatus: 'BLOCKED',
          commitCount: 1,
          changedFiles: 1,
          additions: 2,
          deletions: 1,
          labels: [{ name: 'bug', color: 'ff0000' }],
          assignees: [{ userId: 'gitlab.com:8' }],
        },
      },
    });
    expect(await repo.fetchChecks(42, new AbortController().signal)).toMatchObject({
      success: true,
      data: {
        data: {
          headRefOid: 'head',
          checks: [{ id: 'gitlab:123', status: 'COMPLETED', conclusion: 'FAILURE' }],
        },
      },
    });
    expect(await repo.fetchComments(42, new AbortController().signal)).toMatchObject({
      success: true,
      data: { data: [{ id: 'thread:5', kind: 'review', path: 'src/app.ts', line: 3 }] },
    });
  });

  it('collects jobs and discussions across pagination links', async () => {
    const jobsFirst = '/api/v4/projects/99/pipelines/10/jobs?per_page=100';
    const jobsNext = '/api/v4/projects/99/pipelines/10/jobs?cursor=jobs-next';
    const discussionsFirst = '/api/v4/projects/99/merge_requests/42/discussions?per_page=100';
    const discussionsNext =
      '/api/v4/projects/99/merge_requests/42/discussions?cursor=discussions-next';
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests/42': { data: mr },
      [jobsFirst]: {
        data: [{ id: 123, name: 'build', status: 'failed', web_url: 'https://gitlab.com/job/123' }],
        headers: { link: `<https://gitlab.com${jobsNext}>; rel="next"` },
      },
      [jobsNext]: {
        data: [{ id: 124, name: 'test', status: 'success', web_url: 'https://gitlab.com/job/124' }],
      },
      [discussionsFirst]: {
        data: [
          {
            id: 'thread-1',
            notes: [{ id: 5, body: 'First', created_at: mr.created_at, updated_at: mr.updated_at }],
          },
        ],
        headers: { link: `<https://gitlab.com${discussionsNext}>; rel="next"` },
      },
      [discussionsNext]: {
        data: [
          {
            id: 'thread-2',
            notes: [
              { id: 6, body: 'Second', created_at: mr.created_at, updated_at: mr.updated_at },
            ],
          },
        ],
      },
    });
    const repo = await open(client);

    const checks = await repo.fetchChecks(42, new AbortController().signal);
    expect(checks).toMatchObject({
      success: true,
      data: { data: { checks: [{ id: 'gitlab:123' }, { id: 'gitlab:124' }] } },
    });
    const comments = await repo.fetchComments(42, new AbortController().signal);
    expect(comments).toMatchObject({
      success: true,
      data: {
        data: [
          { id: 'thread-1:5', body: 'First' },
          { id: 'thread-2:6', body: 'Second' },
        ],
      },
    });
  });

  it('rejects redirects and cross-host credential endpoints', async () => {
    const redirect = setup({
      '/api/v4/projects/acme%2Fplatform%2Fapp': {
        data: {},
        status: 302,
        headers: { location: 'https://other.example/project' },
      },
    });
    expect(await redirect.client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: false,
    });
    expect(redirect.fetcher.mock.calls[0]?.[1]?.redirect).toBe('manual');
    expect(redirect.fetcher).toHaveBeenCalledTimes(1);
    const mismatch = setup(project, undefined, undefined, {
      instanceUrl: 'https://other.example',
      apiToken: 'token',
    });
    expect(await mismatch.client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: false,
    });
    expect(mismatch.fetcher).not.toHaveBeenCalled();
  });

  it.each([
    'https://other.example/api/v4/projects/99',
    'https://gitlab.com/api/v4/user',
    'https://gitlab.com/api/v4/projects/99/access_tokens',
    'https://gitlab.com/users/sign_in',
    'https://gitlab.com/projects/99',
    'https://gitlab.com:8443/api/v4/projects/99',
    'http://gitlab.com/api/v4/projects/99',
    '//other.example/api/v4/projects/99',
    'https://user@gitlab.com/api/v4/projects/99',
  ])('does not follow a project redirect to %s', async (location) => {
    const { client, requests } = setup(movedProject(location));
    expect(await client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type: 'refresh_failed', message: 'GitLab request failed (301)' },
    });
    // Every request carries credentials, so the target must never be requested.
    expect(requests.map((request) => request.href)).toEqual([
      'https://gitlab.com/api/v4/projects/acme%2Fplatform%2Fapp',
    ]);
  });

  it.each([
    [401, 'auth_required'],
    [403, 'forbidden'],
    [404, 'not_found_or_no_access'],
    [500, 'refresh_failed'],
    [300, 'refresh_failed'],
  ])('ignores a Location header on a %i response', async (status, type) => {
    const { client, fetcher } = setup({
      ...movedProject('https://gitlab.com/api/v4/projects/99', status),
      '/api/v4/projects/99': { data: { id: 99 } },
    });
    expect(await client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([301, 302, 307, 308])('follows a moved project on a %i response', async (status) => {
    const { client, requests } = setup({
      ...movedProject('/api/v4/projects/99', status),
      '/api/v4/projects/99': { data: { id: 99 } },
    });
    expect(await client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: true,
    });
    expect(requests.map((request) => request.href)).toEqual([
      'https://gitlab.com/api/v4/projects/acme%2Fplatform%2Fapp',
      'https://gitlab.com/api/v4/projects/99',
    ]);
  });

  it.each(['https://', 'http://[bad', 'https://gitlab.com:port/api/v4/projects/99'])(
    'reports the HTTP error when the redirect target %s is malformed',
    async (location) => {
      const { client, fetcher } = setup(movedProject(location));
      expect(await client.openRepository(url, new AbortController().signal)).toMatchObject({
        success: false,
        error: { type: 'refresh_failed', message: 'GitLab request failed (301)' },
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  );

  it('keys a renamed project by the opened URL and keeps the GitLab page for links', async () => {
    const webUrl = 'https://gitlab.test:8443/New-Group/App';
    const moved = { ...mr, web_url: `${webUrl}/-/merge_requests/42`, source_project_id: 100 };
    const { client } = setup(
      {
        '/api/v4/projects/Old-Group%2FApp': {
          data: 'moved',
          status: 301,
          headers: { location: 'https://gitlab.test:8443/api/v4/projects/99' },
        },
        '/api/v4/projects/99': { data: { id: 99, web_url: webUrl } },
        '/api/v4/projects/100': { data: { web_url: 'https://gitlab.test:8443/Fork/App' } },
        '/api/v4/projects/99/merge_requests': { data: [moved] },
        '/api/v4/projects/99/merge_requests/42': { data: moved },
        '/api/v4/projects/99/pipelines/10/jobs': {
          data: [{ id: 1, name: 'build', status: 'success' }],
        },
        '/api/v4/projects/99/merge_requests/42/discussions': {
          data: [
            {
              id: 'thread',
              notes: [{ id: 5, body: 'Hi', author: null, created_at: '', updated_at: '' }],
            },
          ],
        },
        'POST /api/v4/projects/99/merge_requests': { data: moved },
      },
      undefined,
      undefined,
      { instanceUrl: 'https://gitlab.test:8443', apiToken: 'token' }
    );
    const signal = new AbortController().signal;
    const opened = await client.openRepository('git@gitlab.test:Old-Group/App.git', signal);
    if (!opened.success) throw new Error(JSON.stringify(opened.error));
    const key = 'https://gitlab.test/old-group/app';
    expect(opened.data.repositoryUrl).toBe(key);
    expect(await opened.data.fetchOpenPage(null, signal)).toMatchObject({
      data: {
        data: {
          prs: [
            {
              url: `${key}/-/merge_requests/42`,
              webUrl: moved.web_url,
              repositoryUrl: key,
              headRepositoryUrl: 'https://gitlab.test/fork/app',
            },
          ],
        },
      },
    });
    expect(await opened.data.fetchChecks(42, signal)).toMatchObject({
      data: { data: { checks: [{ pullRequestUrl: `${key}/-/merge_requests/42` }] } },
    });
    expect(await opened.data.fetchComments(42, signal)).toMatchObject({
      data: {
        data: [
          {
            pullRequestUrl: `${key}/-/merge_requests/42`,
            url: `${webUrl}/-/merge_requests/42#note_5`,
          },
        ],
      },
    });
    expect(
      await client.createPullRequest(
        {
          repositoryUrl: 'git@gitlab.test:Old-Group/App.git',
          headRepositoryUrl: 'https://gitlab.test:8443/old-group/app',
          head: 'feature',
          base: 'main',
          title: 'Feature',
          draft: false,
        },
        signal
      )
    ).toEqual(ok({ url: `${key}/-/merge_requests/42`, number: 42 }));
  });

  it('reads and creates merge requests on an http instance under a path prefix', async () => {
    const { client, requests } = setup(
      {
        '/gitlab/api/v4/projects/acme%2Fapp': { data: { id: 99 } },
        '/gitlab/api/v4/projects/99/merge_requests': { data: [] },
        '/gitlab/api/v4/projects/acme%2Ffork': { data: { id: 100 } },
        'POST /gitlab/api/v4/projects/100/merge_requests': { data: mr },
      },
      undefined,
      undefined,
      { instanceUrl: 'http://gitlab.test/gitlab', apiToken: 'token' }
    );
    const signal = new AbortController().signal;

    const opened = await client.openRepository('http://gitlab.test/gitlab/acme/app.git', signal);
    if (!opened.success) throw new Error(JSON.stringify(opened.error));
    expect((await opened.data.fetchOpenPage(null, signal)).success).toBe(true);
    expect(requests[0]?.href).toBe('http://gitlab.test/gitlab/api/v4/projects/acme%2Fapp');
    const created = await client.createPullRequest(
      {
        repositoryUrl: 'http://gitlab.test/gitlab/acme/app.git',
        headRepositoryUrl: 'http://gitlab.test/gitlab/acme/fork.git',
        head: 'feature',
        base: 'main',
        title: 'Feature',
        draft: false,
      },
      signal
    );
    expect(created.success).toBe(true);
  });

  it('rejects pagination links outside the credential endpoint', async () => {
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests': {
        data: [mr],
        headers: {
          link: '<https://other.example/api/v4/merge_requests>; rel="next"',
        },
      },
    });
    const repo = await open(client);
    expect(await repo.fetchOpenPage(null, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type: 'sync_failed' },
    });
  });

  it('resolves fork identities once per source project during inventory', async () => {
    const forkUrl = 'https://gitlab.com/acme/forks/app';
    const { client, requests } = setup({
      ...project,
      '/api/v4/projects/100': { data: { web_url: forkUrl } },
      '/api/v4/projects/99/merge_requests': {
        data: [
          { ...mr, source_project_id: 100 },
          { ...mr, iid: 43, source_project_id: 100 },
        ],
      },
    });
    const repo = await open(client);
    expect(await repo.fetchOpenPage(null, new AbortController().signal)).toMatchObject({
      success: true,
      data: { data: { prs: [{ headRepositoryUrl: forkUrl }, { headRepositoryUrl: forkUrl }] } },
    });
    expect(requests.filter((request) => request.pathname === '/api/v4/projects/100')).toHaveLength(
      1
    );
    expect(requests.some((request) => /merge_requests\/\d/.test(request.pathname))).toBe(false);
  });

  it('fetches label colors when the single-MR response contains only label names', async () => {
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests/42': { data: { ...mr, labels: ['bug'] } },
      '/api/v4/projects/99/merge_requests/42/approvals': { data: { approved: true } },
      '/api/v4/projects/99/merge_requests/42/commits': { data: [] },
      '/api/v4/projects/99/merge_requests/42/diffs': { data: [] },
      '/api/v4/projects/99/merge_requests?iids[]=42&with_labels_details=true': { data: [mr] },
    });
    const repo = await open(client);
    expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
      success: true,
      data: { data: { labels: [{ name: 'bug', color: 'ff0000' }], reviewDecision: 'APPROVED' } },
    });
  });

  it.each([
    ['ci_still_running', 'running', 'UNSTABLE', 'PENDING'],
    ['blocked_status', 'success', 'BLOCKED', 'SUCCESS'],
    ['external_status_checks', 'success', 'BLOCKED', 'SUCCESS'],
    ['merge_request_blocked', 'success', 'BLOCKED', 'SUCCESS'],
    ['checking', 'success', 'UNKNOWN', 'SUCCESS'],
  ])(
    'maps detailed merge status %s with a %s pipeline to %s',
    async (detailedMergeStatus, pipelineStatus, mergeStateStatus, checkSummary) => {
      const { client } = setup({
        ...project,
        '/api/v4/projects/99/merge_requests/42': {
          data: {
            ...mr,
            detailed_merge_status: detailedMergeStatus,
            head_pipeline: { id: 10, status: pipelineStatus },
          },
        },
        '/api/v4/projects/99/merge_requests/42/approvals': { data: {} },
        '/api/v4/projects/99/merge_requests/42/commits': { data: [] },
        '/api/v4/projects/99/merge_requests/42/diffs': { data: [] },
      });
      const repo = await open(client);
      expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
        success: true,
        data: { data: { mergeableStatus: 'UNKNOWN', mergeStateStatus, checkSummary } },
      });
    }
  );

  it('reports a missing MR from the MR request alone', async () => {
    const { client, requests } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests/42': { data: {}, status: 404 },
    });
    const repo = await open(client);
    expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type: 'not_found_or_no_access' },
    });
    expect(requests).toHaveLength(2);
  });

  const mergedMr = '/api/v4/projects/99/merge_requests/42';
  const mergedMrResponses = {
    ...project,
    [mergedMr]: { data: { ...mr, state: 'merged', labels: ['bug'] } },
    [`${mergedMr}/approvals`]: { data: {} },
    [`${mergedMr}/commits`]: { data: [] },
    [`${mergedMr}/diffs`]: { data: [] },
    '/api/v4/projects/99/merge_requests': { data: [{ ...mr, state: 'merged' }] },
  };
  it.each([
    ['approvals', `${mergedMr}/approvals`],
    ['commits', `${mergedMr}/commits`],
    ['diffs', `${mergedMr}/diffs`],
    ['label details', '/api/v4/projects/99/merge_requests'],
  ])('does not report a merged MR as missing when its %s return 404', async (_name, path) => {
    const { client } = setup({ ...mergedMrResponses, [path]: { data: {}, status: 404 } });
    const repo = await open(client);
    expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type: 'refresh_failed', message: 'GitLab request failed (404)' },
    });
  });

  it.each(
    [mergedMr, `${mergedMr}/approvals`].flatMap((path) => [
      [path, 401, 'auth_required'] as const,
      [path, 403, 'forbidden'] as const,
      [path, 429, 'rate_limited'] as const,
    ])
  )('keeps the error type when %s returns %s', async (path, status, type) => {
    const { client } = setup({ ...mergedMrResponses, [path]: { data: {}, status } });
    const repo = await open(client);
    expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type },
    });
  });

  /** Holds the responses for these paths until released; like fetch, an abort rejects them. */
  function holdResponses(fetcher: ReturnType<typeof setup>['fetcher'], paths: string[]) {
    const respond = fetcher.getMockImplementation()!;
    const held = new Map(
      paths.map((path) => {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => {
          resolve = done;
        });
        return [path, { promise, resolve, signals: [] as AbortSignal[] }];
      })
    );
    fetcher.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const hold = url.searchParams.has('page') ? undefined : held.get(url.pathname);
      const signal = init?.signal;
      if (hold && signal) {
        hold.signals.push(signal);
        await Promise.race([
          hold.promise,
          new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          ),
        ]);
      }
      return await respond(input, init);
    });
    return {
      release: (path: string) => held.get(path)!.resolve(),
      signals: (path: string) => held.get(path)!.signals,
    };
  }

  it.each([404, 500])('stops the other detail reads when approvals return %s', async (status) => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const [approvals, commits, diffs] = ['approvals', 'commits', 'diffs'].map(
        (name) => `${mergedMr}/${name}`
      );
      const nextPage = { headers: { 'x-next-page': '2' } };
      const { client, requests, fetcher } = setup({
        ...mergedMrResponses,
        [approvals]: { data: {}, status },
        [commits]: { data: [{ id: 'head' }], ...nextPage },
        [`${commits}?per_page=100&page=2`]: { data: [] },
        [diffs]: { data: [{ diff: '+line' }], ...nextPage },
        [`${diffs}?per_page=100&page=2`]: { data: [] },
      });
      const { release, signals } = holdResponses(fetcher, [approvals, commits, diffs]);
      const repo = await open(client);
      const pending = repo.fetchPullRequest(42, new AbortController().signal);
      await vi.waitFor(() =>
        expect([approvals, commits, diffs].map((path) => signals(path).length)).toEqual([1, 1, 1])
      );
      release(approvals);
      expect(await pending).toMatchObject({
        success: false,
        error: { type: 'refresh_failed', message: `GitLab request failed (${status})` },
      });
      release(commits);
      release(diffs);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(requests.filter((request) => request.searchParams.has('page'))).toEqual([]);
      expect([commits, diffs].map((path) => signals(path)[0]?.aborted)).toEqual([true, true]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('keeps a request that another MR read still needs when one read fails', async () => {
    const otherMr = '/api/v4/projects/99/merge_requests/43';
    const source = '/api/v4/projects/100';
    const approvals = `${mergedMr}/approvals`;
    const { client, requests, fetcher } = setup({
      ...mergedMrResponses,
      [mergedMr]: { data: { ...mr, source_project_id: 100 } },
      [approvals]: { data: {}, status: 404 },
      [otherMr]: { data: { ...mr, iid: 43, source_project_id: 100 } },
      [`${otherMr}/approvals`]: { data: {} },
      [`${otherMr}/commits`]: { data: [] },
      [`${otherMr}/diffs`]: { data: [] },
      [source]: { data: { web_url: 'https://gitlab.com/fork/app' } },
    });
    const { release, signals } = holdResponses(fetcher, [approvals, source]);
    const repo = await open(client);
    const failing = repo.fetchPullRequest(42, new AbortController().signal);
    await vi.waitFor(() => expect(signals(source)).toHaveLength(1));
    // The second read joins the source project request that the first one started.
    const other = repo.fetchPullRequest(43, new AbortController().signal);
    await vi.waitFor(() =>
      expect(requests.map((request) => request.pathname)).toContain(`${otherMr}/diffs`)
    );
    release(approvals);
    expect(await failing).toMatchObject({ success: false, error: { type: 'refresh_failed' } });
    expect(signals(source)[0]?.aborted).toBe(false);
    release(source);
    expect(await other).toMatchObject({
      success: true,
      data: { data: { identifier: '!43', headRepositoryUrl: 'https://gitlab.com/fork/app' } },
    });
    expect(signals(source)).toHaveLength(1);
  });

  it('does not report complete diff counts when GitLab truncates a diff', async () => {
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests/42': { data: { ...mr, changes_count: '1000+' } },
      '/api/v4/projects/99/merge_requests/42/approvals': { data: {} },
      '/api/v4/projects/99/merge_requests/42/commits': { data: [] },
      '/api/v4/projects/99/merge_requests/42/diffs': {
        data: [{ diff: '+partial', too_large: true }],
      },
    });
    const repo = await open(client);
    expect(await repo.fetchPullRequest(42, new AbortController().signal)).toMatchObject({
      success: true,
      data: { data: { additions: null, deletions: null, changedFiles: null } },
    });
  });

  it('uses the pipeline project and keeps blocking manual jobs pending', async () => {
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests/42': {
        data: { ...mr, head_pipeline: { id: 10, status: 'manual', project_id: 100 } },
      },
      '/api/v4/projects/100/pipelines/10/jobs': {
        data: [
          { id: 1, name: 'deploy', status: 'manual', allow_failure: false },
          { id: 2, name: 'optional', status: 'manual', allow_failure: true },
        ],
      },
    });
    const repo = await open(client);
    expect(await repo.fetchChecks(42, new AbortController().signal)).toMatchObject({
      success: true,
      data: {
        data: {
          headRefOid: 'head',
          checks: [
            { name: 'deploy', status: 'IN_PROGRESS', conclusion: null },
            { name: 'optional', status: 'COMPLETED', conclusion: 'NEUTRAL' },
          ],
        },
      },
    });
  });

  it('creates draft merge requests from a nested fork into the target project', async () => {
    const { client, fetcher } = setup({
      ...project,
      '/api/v4/projects/acme%2Fforks%2Fapp': { data: { id: 100 } },
      'POST /api/v4/projects/100/merge_requests': { data: mr },
    });
    expect(
      await client.createPullRequest(
        {
          repositoryUrl: url,
          headRepositoryUrl: 'https://gitlab.com/acme/forks/app',
          head: 'feature',
          base: 'main',
          title: 'Feature',
          body: 'Description',
          draft: true,
        },
        new AbortController().signal
      )
    ).toEqual(ok({ url: mr.web_url, number: 42 }));
    const write = fetcher.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(write?.[1]?.body))).toEqual({
      target_project_id: 99,
      source_branch: 'feature',
      target_branch: 'main',
      title: 'Draft: Feature',
      description: 'Description',
    });
  });

  it('rejects cross-host creation before accessing credentials or sending requests', async () => {
    const { client, fetcher } = setup(project);
    expect(
      await client.createPullRequest(
        {
          repositoryUrl: url,
          headRepositoryUrl: 'https://elsewhere.example/group/app',
          head: 'feature',
          base: 'main',
          title: 'Feature',
          draft: false,
        },
        new AbortController().signal
      )
    ).toMatchObject({ success: false, error: { type: 'cross_host_pr' } });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['merge', 'squash', 'rebase'] as const)(
    'merges with %s and an expected head SHA',
    async (strategy) => {
      const { client, fetcher } = setup({
        ...project,
        '/api/v4/projects/99': { data: { merge_method: 'ff' } },
        'PUT /api/v4/projects/99/merge_requests/42/merge': {
          data: { ...mr, state: 'merged', merge_commit_sha: 'merged' },
        },
      });
      expect(
        await client.mergePullRequest(
          url,
          42,
          { strategy, commitHeadOid: 'head' },
          new AbortController().signal
        )
      ).toEqual(ok({ sha: 'merged', merged: true }));
      const write = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT');
      expect(JSON.parse(String(write?.[1]?.body))).toEqual({
        squash: strategy === 'squash',
        sha: 'head',
      });
    }
  );

  it('refuses rebase-only merging on merge-commit projects and refuses bypass', async () => {
    const { client, fetcher } = setup({
      ...project,
      '/api/v4/projects/99': { data: { merge_method: 'merge' } },
    });
    for (const options of [
      { strategy: 'rebase' as const },
      { strategy: 'merge' as const, bypassRequirements: true },
    ]) {
      expect(
        await client.mergePullRequest(url, 42, options, new AbortController().signal)
      ).toMatchObject({ success: false, error: { type: 'merge_failed' } });
    }
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('clears the draft title prefix and verifies the returned draft state', async () => {
    const { client, fetcher } = setup({
      ...project,
      'GET /api/v4/projects/99/merge_requests/42': { data: mr },
      'PUT /api/v4/projects/99/merge_requests/42': {
        data: { ...mr, title: 'Feature', draft: false },
      },
    });
    expect(await client.markReadyForReview(url, 42, new AbortController().signal)).toEqual(ok());
    const write = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(write?.[1]?.body))).toEqual({ title: 'Feature' });
  });

  it('reports a failed mark-ready when GitLab still returns draft state', async () => {
    const { client } = setup({ ...project, '/api/v4/projects/99/merge_requests/42': { data: mr } });
    expect(await client.markReadyForReview(url, 42, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type: 'mark_ready_failed' },
    });
  });

  it.each(['create', 'merge', 'ready'] as const)(
    'maps forbidden %s writes to actionable scope help',
    async (operation) => {
      const { client } = setup({
        ...project,
        '/api/v4/projects/99/merge_requests/42': { data: mr },
        'PUT /api/v4/projects/99/merge_requests/42': { data: {}, status: 403 },
        'PUT /api/v4/projects/99/merge_requests/42/merge': { data: {}, status: 403 },
        'POST /api/v4/projects/99/merge_requests': { data: {}, status: 403 },
      });
      const signal = new AbortController().signal;
      const result =
        operation === 'create'
          ? await client.createPullRequest(
              { repositoryUrl: url, head: 'feature', base: 'main', title: 'Feature', draft: false },
              signal
            )
          : operation === 'merge'
            ? await client.mergePullRequest(url, 42, { strategy: 'merge' }, signal)
            : await client.markReadyForReview(url, 42, signal);
      expect(result).toMatchObject({
        success: false,
        error: {
          type: 'auth_required',
          integrationId: 'gitlab',
          hint: expect.stringContaining('api scope'),
        },
      });
    }
  );

  it('keeps omitted file diff counts unknown', async () => {
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests/42/diffs': {
        data: [{ new_path: 'large.ts', old_path: 'large.ts', diff: '', too_large: true }],
      },
    });
    expect(await client.getPullRequestFiles(url, 42, new AbortController().signal)).toEqual(
      ok([
        {
          filename: 'large.ts',
          status: 'modified',
          additions: null,
          deletions: null,
          patch: undefined,
        },
      ])
    );
  });

  it('reports a stale head failure without retrying the merge', async () => {
    const { client, fetcher } = setup({
      ...project,
      'PUT /api/v4/projects/99/merge_requests/42/merge': { data: {}, status: 409 },
    });
    expect(
      await client.mergePullRequest(
        url,
        42,
        { strategy: 'merge', commitHeadOid: 'old-head' },
        new AbortController().signal
      )
    ).toMatchObject({
      success: false,
      error: { type: 'merge_failed', message: expect.stringContaining('source branch changed') },
    });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);
  });

  it('maps paginated file diffs and preserves patches', async () => {
    const { client } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests/42/diffs': {
        data: [
          {
            new_path: 'new.ts',
            old_path: 'old.ts',
            renamed_file: true,
            diff: '@@ -1 +1 @@\n-old\n+new',
          },
        ],
        headers: { 'x-next-page': '2' },
      },
      '/api/v4/projects/99/merge_requests/42/diffs?per_page=100&page=2': {
        data: [{ new_path: 'gone.ts', old_path: 'gone.ts', deleted_file: true, diff: '-gone' }],
      },
    });
    expect(await client.getPullRequestFiles(url, 42, new AbortController().signal)).toMatchObject({
      success: true,
      data: [
        {
          filename: 'new.ts',
          status: 'renamed',
          additions: 1,
          deletions: 1,
          patch: expect.stringContaining('+new'),
        },
        { filename: 'gone.ts', status: 'removed' },
      ],
    });
  });

  it('sends the incremental boundary to GitLab', async () => {
    const boundary = '2026-01-01T00:00:00Z';
    const { client, requests } = setup({
      ...project,
      '/api/v4/projects/99/merge_requests': { data: [] },
    });
    const repo = await open(client);
    expect(
      await repo.fetchHistoryPage(null, new AbortController().signal, undefined, boundary)
    ).toMatchObject({ success: true });
    expect(requests[1]?.searchParams.get('updated_after')).toBe(boundary);
  });

  it('fails closed for malformed credentials and maps API authorization errors', async () => {
    const { client, fetcher } = setup(project, {
      type: 'account_unresolvable',
      host: 'gitlab.com',
      message: 'No account',
    });
    expect(await client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type: 'account_not_found', integrationId: 'gitlab' },
    });
    expect(fetcher).not.toHaveBeenCalled();
    const malformed = setup(project, undefined, undefined, { instanceUrl: 'https://gitlab.com' });
    expect(await malformed.client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type: 'token_missing', integrationId: 'gitlab' },
    });
    expect(malformed.fetcher).not.toHaveBeenCalled();
    const denied = setup({ '/api/v4/projects/acme%2Fplatform%2Fapp': { data: {}, status: 401 } });
    expect(await denied.client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type: 'auth_required', integrationId: 'gitlab' },
    });
  });

  it('feeds GitLab response limits to its own rate gate', async () => {
    const gate: RateGate = { acquire: vi.fn(async () => {}), observe: vi.fn() };
    const { client } = setup(
      {
        '/api/v4/projects/acme%2Fplatform%2Fapp': {
          data: { id: 99 },
          headers: { 'ratelimit-remaining': '100', 'ratelimit-reset': '200' },
        },
      },
      undefined,
      gate
    );
    await open(client);
    expect(gate.acquire).toHaveBeenCalledWith(1, expect.any(AbortSignal));
    expect(gate.observe).toHaveBeenCalledWith({
      remaining: 100,
      resetAtMs: 200_000,
      retryAfterMs: undefined,
    });
  });

  it.each([
    [403, 'forbidden'],
    [404, 'not_found_or_no_access'],
    [429, 'rate_limited'],
  ])('maps GitLab HTTP %s to %s', async (status, type) => {
    const { client } = setup({
      '/api/v4/projects/acme%2Fplatform%2Fapp': { data: {}, status },
    });
    expect(await client.openRepository(url, new AbortController().signal)).toMatchObject({
      success: false,
      error: { type },
    });
  });
});
