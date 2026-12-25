/**
 * Runs the service, engine, GitHub client and SQLite store together against a fake GitHub that, like
 * the real one, resolves names case-insensitively, follows renames, and answers with its own
 * canonical URLs.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SqliteConnection, StoreHandle } from '@emdash/core/primitives/sqlite-store/api';
import { betterSqlite3Driver } from '@emdash/core/primitives/sqlite-store/node';
import {
  GitHubPullRequestClient,
  type GitHubPullRequestClientOptions,
} from '@emdash/plugins/pull-requests/github';
import { ok } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { createStubLogger } from '@emdash/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PullRequestEngine } from './engine/pull-request-engine';
import { PullRequestService } from './pull-request-service';
import { PullRequestStore, pullRequestSqliteStore } from './store';

type Octokit = ReturnType<NonNullable<GitHubPullRequestClientOptions['createOctokit']>>;
type FakePullRequest = {
  number: number;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  /** `null` once the head repository is deleted. */
  head: string | null;
  branch: string;
};

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const defaultPullRequests: FakePullRequest[] = [
  { number: 1, state: 'OPEN', head: 'NewOrg/New-Repo', branch: 'feature' },
  { number: 2, state: 'OPEN', head: 'ForkUser/New-Repo', branch: 'fork-feature' },
  { number: 3, state: 'MERGED', head: 'NewOrg/New-Repo', branch: 'merged-feature' },
];

/** `origin` is the web origin GitHub reports, whatever URL the repository was opened with. */
function fakeGitHub(origin: string, pullRequests: FakePullRequest[]): Octokit {
  const names = new Set(['neworg/new-repo', 'old-org/old-repo']);
  const resolve = ({ owner, repo }: { owner: string; repo: string }) => {
    if (!names.has(`${owner}/${repo}`.toLowerCase())) throw new Error(`Unknown ${owner}/${repo}`);
  };
  const node = (pr: FakePullRequest) => ({
    number: pr.number,
    title: `PR ${pr.number}`,
    url: `${origin}/NewOrg/New-Repo/pull/${pr.number}`,
    state: pr.state,
    isDraft: false,
    createdAt: new Date(Date.now() - 86_400_000).toISOString(),
    updatedAt: new Date(Date.now() - 3_600_000).toISOString(),
    headRefName: pr.branch,
    headRefOid: `head-${pr.number}`,
    baseRefName: 'main',
    baseRefOid: 'base',
    body: 'Description',
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    author: { databaseId: 1, login: 'octocat', avatarUrl: '' },
    headRepository: pr.head === null ? null : { url: `${origin}/${pr.head}` },
    baseRepository: { url: `${origin}/NewOrg/New-Repo` },
    labels: { nodes: [{ name: 'bug', color: 'ff0000' }] },
    assignees: { nodes: [] },
    reviewDecision: null,
  });
  const listComments = vi.fn();
  return {
    graphql: async (
      query: string,
      variables: { owner: string; repo: string; number: number }
    ): Promise<unknown> => {
      resolve(variables);
      const found = pullRequests.find((pr) => pr.number === variables.number);
      if (query.includes('getPrCheckRunsByUrl')) {
        const statusCheckRollup = {
          contexts: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ __typename: 'StatusContext', context: 'CI', state: 'SUCCESS' }],
          },
        };
        const commit = { oid: `head-${variables.number}`, statusCheckRollup };
        return { repository: { pullRequest: { commits: { nodes: [{ commit }] } } } };
      }
      if (query.includes('getPullRequestByNumber'))
        return { repository: { pullRequest: found ? node(found) : null } };
      const listed = query.includes('openPullRequests')
        ? pullRequests.filter((pr) => pr.state === 'OPEN')
        : pullRequests;
      return {
        repository: {
          pullRequests: {
            nodes: listed.map(node),
            totalCount: listed.length,
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    },
    paginate: async (method: unknown, input: { owner: string; repo: string }) => {
      resolve(input);
      if (method !== listComments) return [];
      return [
        {
          id: 7,
          body: 'Looks good',
          html_url: `${origin}/NewOrg/New-Repo/pull/1#issuecomment-7`,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
          user: null,
        },
      ];
    },
    rest: {
      issues: { listComments },
      pulls: {
        listReviewComments: vi.fn(),
        listReviews: vi.fn(),
        create: async (input: { owner: string; repo: string }) => {
          resolve(input);
          return { data: { number: 1, html_url: `${origin}/NewOrg/New-Repo/pull/1` } };
        },
      },
    },
  } as unknown as Octokit;
}

async function start(
  options: {
    origin?: string;
    handle?: StoreHandle<SqliteConnection>;
    pullRequests?: FakePullRequest[];
  } = {}
): Promise<{
  service: PullRequestService;
  store: PullRequestStore;
  handle: StoreHandle<SqliteConnection>;
  open: (...urls: string[]) => Promise<void>;
}> {
  const scope: Scope = createScope({ label: 'repository-keying' });
  const handle = options.handle ?? (await pullRequestSqliteStore.openTemp());
  scope.add(() => handle.close());
  cleanups.push(() => scope.dispose());
  const { logger } = createStubLogger();
  const auth = {
    resolveIntegration: async () => ok({ integrationId: 'github' }),
    resolveAuth: async () =>
      ok({
        integrationId: 'github',
        accountId: 'account-1',
        credentials: { accessToken: 'token', apiBaseUrl: 'https://api.github.com' },
      }),
  };
  const store = new PullRequestStore(handle);
  const service = new PullRequestService({
    scope,
    store,
    logger,
    githubAuth: auth,
    engine: new PullRequestEngine({
      auth,
      scope,
      logger,
      createClient: (_id, host) =>
        new GitHubPullRequestClient(host, {
          createOctokit: () =>
            fakeGitHub(
              options.origin ?? 'https://github.com',
              options.pullRequests ?? defaultPullRequests
            ),
        }),
    }),
  });
  return {
    service,
    store,
    handle,
    /** Opens the projects as the app does, and waits for the automatic open and history syncs. */
    open: async (...urls) => {
      for (const url of urls) expect(service.registerRepository(url)).toEqual(ok());
      await vi.waitFor(() => {
        for (const url of urls) expect(numbers(service, url, 'not-open')).toEqual([3]);
      });
    },
  };
}

function list(
  service: PullRequestService,
  repositoryUrl: string,
  status: 'all' | 'open' | 'not-open' = 'all'
) {
  const result = service.listPullRequests({
    repositoryUrls: [repositoryUrl],
    limit: 50,
    cursor: null,
    filters: { status },
  });
  if (!result.success) throw new Error(result.error.type);
  return result.data.prs;
}

function numbers(service: PullRequestService, url: string, status?: 'open' | 'not-open') {
  return list(service, url, status)
    .map((pr) => Number(pr.identifier?.slice(1)))
    .sort((a, b) => a - b);
}

function count(handle: StoreHandle<SqliteConnection>, table: string): number {
  return handle.connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? -1;
}

describe('repositories opened under a URL GitHub spells differently', () => {
  it.each([
    ['another letter case', 'https://github.com/neworg/NEW-repo', 'https://github.com'],
    ['an uppercase .GIT suffix', 'https://github.com/NewOrg/New-Repo.GIT', 'https://github.com'],
    ['its name before a rename', 'https://github.com/old-org/old-repo', 'https://github.com'],
    ['SSH, for a custom web port', 'git@ghe.test:NewOrg/New-Repo.git', 'https://ghe.test:8443'],
    ['HTTPS, for an http-only host', 'https://ghe.test/NewOrg/New-Repo', 'http://ghe.test'],
    ['a www. alias', 'https://www.ghe.test/NewOrg/New-Repo', 'https://ghe.test'],
  ])('lists, associates and refreshes PRs opened with %s', async (_case, url, origin) => {
    const app = await start({ origin });
    await app.open(url);

    expect(numbers(app.service, url)).toEqual([1, 2, 3]);
    expect(app.service.getPullRequestsForHead(url, url, 'feature')).toMatchObject({
      success: true,
      data: { prs: [{ identifier: '#1' }] },
    });
    expect(
      await app.service.refreshPullRequest({
        repositoryUrl: url,
        number: 1,
        comments: true,
        policy: 'force',
      })
    ).toEqual(ok());
    const [pr] = list(app.service, url, 'open').filter((entry) => entry.identifier === '#1');
    expect(pr?.checks).toMatchObject([{ name: 'CI', conclusion: 'SUCCESS' }]);
    expect(app.store.getComments(pr?.url ?? '')).toMatchObject([{ body: 'Looks good' }]);
    // The page a person opens stays GitHub's own, with its port and scheme.
    expect(pr?.webUrl).toBe(`${origin}/NewOrg/New-Repo/pull/1`);
  });

  it.each([
    ['another letter case', 'https://github.com/FORKUSER/new-repo.git', 'https://github.com'],
    ['SSH, for a custom web port', 'git@ghe.test:ForkUser/New-Repo.git', 'https://ghe.test:8443'],
  ])('matches a fork head pushed to with %s', async (_case, forkUrl, origin) => {
    const app = await start({ origin });
    const url = `${origin}/NewOrg/New-Repo`;
    await app.open(url);
    const result = app.service.getPullRequestsForHead(url, forkUrl, 'fork-feature');
    if (!result.success) throw new Error(result.error.type);
    expect(result.data.prs.map((pr) => pr.identifier)).toEqual(['#2']);
    expect(result.data.prs[0]?.headRepositoryUrl).not.toBe(result.data.prs[0]?.repositoryUrl);
    expect(app.service.getPullRequestsForHead(url, url, 'fork-feature')).toMatchObject({
      data: { prs: [] },
    });
  });

  it('does not match a PR from a deleted fork to a base branch of the same name', async () => {
    const app = await start({
      pullRequests: [
        ...defaultPullRequests,
        { number: 4, state: 'OPEN', head: null, branch: 'feature' },
      ],
    });
    const url = 'https://github.com/NewOrg/New-Repo';
    await app.open(url);
    expect(numbers(app.service, url)).toEqual([1, 2, 3, 4]);
    const result = app.service.getPullRequestsForHead(url, url, 'feature');
    if (!result.success) throw new Error(result.error.type);
    expect(result.data.prs.map((pr) => pr.identifier)).toEqual(['#1']);
  });

  it('returns the stored key when it creates a PR', async () => {
    const app = await start();
    const url = 'https://github.com/Old-Org/Old-Repo';
    await app.open(url);
    const created = await app.service.createPullRequest(
      { repositoryUrl: url, head: 'feature', base: 'main', title: 'PR 1', draft: false },
      new AbortController().signal
    );
    if (!created.success) throw new Error(created.error.type);
    expect(app.service.getPullRequestByUrl(url, created.data.url)).toMatchObject({
      data: { pr: { identifier: '#1' } },
    });
  });

  it.each([
    'https://github.com/NewOrg/New-Repo/pull/1',
    'http://github.com/neworg/new-repo/pull/1',
  ])('resolves the breadcrumb %s that an older version recorded', async (breadcrumb) => {
    const app = await start();
    const url = 'https://github.com/NewOrg/New-Repo';
    await app.open(url);
    expect(app.service.getPullRequestByUrl(url, breadcrumb)).toMatchObject({
      data: { pr: { identifier: '#1' } },
    });
  });
});

describe('a task breadcrumb that holds the provider page of a PR', () => {
  it.each([
    [
      'the current name of a renamed repository',
      'https://github.com/old-org/old-repo',
      'https://github.com',
      'https://github.com/NewOrg/New-Repo/pull/2',
    ],
    [
      'another letter case and a trailing slash',
      'https://github.com/old-org/old-repo',
      'https://github.com',
      'https://github.com/neworg/new-repo/pull/2/',
    ],
    [
      'the web port an SSH remote omits',
      'git@ghe.test:NewOrg/New-Repo.git',
      'https://ghe.test:8443',
      'https://ghe.test:8443/NewOrg/New-Repo/pull/2',
    ],
    [
      'an http-only page of a renamed repository',
      'https://ghe.test/old-org/old-repo',
      'http://ghe.test',
      'http://ghe.test/NewOrg/New-Repo/pull/2',
    ],
  ])('finds the PR through %s', async (_case, url, origin, breadcrumb) => {
    const app = await start({ origin });
    await app.open(url);
    expect(app.service.getPullRequestByUrl(url, breadcrumb)).toMatchObject({
      success: true,
      data: { pr: { identifier: '#2' } },
    });
  });

  it('gives each clone of a renamed repository its own row, and other repositories none', async () => {
    const app = await start();
    const breadcrumb = 'https://github.com/NewOrg/New-Repo/pull/2';
    const [renamed, current] = [
      'https://github.com/old-org/old-repo',
      'https://github.com/neworg/new-repo',
    ];
    await app.open(renamed, current);
    // The fork is the head repository of this very PR, which still is not a PR of the fork.
    for (const other of ['https://github.com/forkuser/new-repo', 'https://github.com/acme/other'])
      app.store.registerRepository(other);
    const lookup = (repositoryUrl: string) => {
      const result = app.service.getPullRequestByUrl(repositoryUrl, breadcrumb);
      if (!result.success) throw new Error(result.error.type);
      return result.data.pr?.repositoryUrl ?? null;
    };
    expect(lookup(renamed)).toBe(renamed);
    expect(lookup(current)).toBe(current);
    expect(lookup('https://github.com/forkuser/new-repo')).toBeNull();
    expect(lookup('https://github.com/acme/other')).toBeNull();
  });
});

describe('several clones of one repository', () => {
  it('lists an upstream PR once for its fork, and once for each upstream clone', async () => {
    const app = await start();
    const upstreams = ['https://github.com/old-org/old-repo', 'https://github.com/neworg/new-repo'];
    const fork = 'https://github.com/forkuser/new-repo';
    await app.open(...upstreams);
    app.store.registerRepository(fork);

    expect(numbers(app.service, fork)).toEqual([2]);
    expect(app.service.getPullRequestsForBranch(fork, 'fork-feature')).toMatchObject({
      data: { prs: [{ identifier: '#2' }] },
    });
    for (const url of upstreams) {
      expect(numbers(app.service, url)).toEqual([1, 2, 3]);
      expect(list(app.service, url).map((pr) => pr.repositoryUrl)).toEqual([url, url, url]);
    }
    expect(count(app.handle, 'pull_requests')).toBe(6);
  });

  it('loads checks and comments for a renamed and a current clone side by side', async () => {
    const app = await start();
    const urls = ['https://github.com/old-org/old-repo', 'https://github.com/NewOrg/New-Repo'];
    await app.open(...urls);
    const refresh = (repositoryUrl: string) =>
      app.service.refreshPullRequest({
        repositoryUrl,
        number: 1,
        comments: true,
        policy: 'force',
      });
    expect(await Promise.all(urls.map(refresh))).toEqual([ok(), ok()]);
    // The second round replaces rows that already exist for the other clone.
    expect(await Promise.all(urls.map(refresh))).toEqual([ok(), ok()]);
    for (const url of urls) {
      const pr = app.store.getPullRequestByNumber(url.toLowerCase(), 1);
      expect(pr?.checks).toMatchObject([{ name: 'CI' }]);
      expect(app.store.getComments(pr?.url ?? '')).toMatchObject([{ body: 'Looks good' }]);
    }
    expect(count(app.handle, 'pull_request_checks')).toBe(2);
    expect(count(app.handle, 'pull_request_comments')).toBe(2);
  });

  it('shares one row per PR between clones that differ only in case', async () => {
    const app = await start();
    await app.open('https://github.com/NewOrg/New-Repo', 'https://github.com/neworg/new-repo');
    expect(count(app.handle, 'registered_repositories')).toBe(1);
    expect(count(app.handle, 'pull_requests')).toBe(3);
  });
});

describe('upgrading a pull-requests.db from v1.2.25', () => {
  it('re-syncs open and closed PRs that the old keys had hidden, leaving no old rows', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'emdash-pr-upgrade-'));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'pull-requests.db');
    const opened = 'https://github.com/old-org/old-repo';
    const canonical = 'https://github.com/NewOrg/New-Repo';
    const old = betterSqlite3Driver.open(path);
    old.exec(
      await readFile(new URL('./store/fixtures/pull-requests-v1.2.25.sql', import.meta.url), 'utf8')
    );
    // v1.2.25 stored PRs under GitHub's URL and marked history complete under the opened one.
    old.exec(`
      INSERT INTO registered_repositories VALUES ('repo-1', '${opened}', 1, 1);
      INSERT INTO sync_cursors VALUES ('repo-1', 'full', '2099-01-01T00:00:00Z', NULL, 1);
    `);
    for (const { number, state } of defaultPullRequests)
      old.run(
        `INSERT INTO pull_requests (url, repository_url, base_ref_name, base_ref_oid,
          head_repository_url, head_ref_name, head_ref_oid, identifier, title, status,
          pull_request_created_at, pull_request_updated_at)
        VALUES (?, ?, 'main', 'base', ?, 'feature', 'old', ?, 'Old', ?, '2026-01-01', '2026-01-01')`,
        [
          `${canonical}/pull/${number}`,
          canonical,
          canonical,
          `#${number}`,
          state === 'OPEN' ? 'open' : 'merged',
        ]
      );
    old.close();

    const app = await start({ handle: pullRequestSqliteStore.open(path) });
    await app.open(opened);

    expect(numbers(app.service, opened, 'open')).toEqual([1, 2]);
    expect(numbers(app.service, opened, 'not-open')).toEqual([3]);
    expect(
      app.handle.connection.all(
        `SELECT url FROM pull_requests
        WHERE repository_url NOT IN (SELECT repository_url FROM registered_repositories)`
      )
    ).toEqual([]);
    expect(count(app.handle, 'pull_requests')).toBe(3);
  });
});
