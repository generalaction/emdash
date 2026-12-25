import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileDrizzleSchemaToSql } from '@emdash/core/primitives/sqlite-store/codegen';
import { fingerprintDerivedSchema } from '@emdash/core/primitives/sqlite-store/node';
import type { PullRequest, PullRequestComment } from '@emdash/plugins/pull-requests/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { PullRequestStore } from './pull-request-store';
import * as schema from './schema';
import { schemaFingerprint, schemaSqlStatements } from './schema-sql.generated';
import { pullRequestSqliteStore } from './store';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

describe('pull request schema', () => {
  it('matches the checked-in in-memory Drizzle compilation', async () => {
    const statements = await compileDrizzleSchemaToSql(schema);
    expect(statements).toEqual([...schemaSqlStatements]);
    expect(fingerprintDerivedSchema(statements)).toBe(schemaFingerprint);
  });

  it('persists no account binding (identity is a per-sync runtime parameter)', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const columnNames = (table: string) =>
      handle.connection
        .all<{ name: string }>(`PRAGMA table_info(${table})`)
        .map((column) => column.name);
    expect(columnNames('registered_repositories')).not.toContain('account_key');
    expect(columnNames('sync_cursors')).not.toContain('account_key');
  });

  it.each([
    ['the schema changes', schemaFingerprint - 1],
    // Builds with #3869 alone cached deleted-fork heads as the base repository at this version.
    ['the same schema was cached by an older data revision', schemaFingerprint],
  ])('rebuilds derived data when %s', async (_case, cachedVersion) => {
    const directory = await mkdtemp(join(tmpdir(), 'emdash-pr-store-'));
    cleanups.push(async () => await rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'pull-requests.db');
    const first = pullRequestSqliteStore.open(path);
    new PullRequestStore(first).registerRepository('https://github.com/emdash/emdash');
    first.connection.exec(`PRAGMA user_version = ${cachedVersion}`);
    first.close();

    const reopened = pullRequestSqliteStore.open(path);
    cleanups.push(() => reopened.close());
    expect(
      reopened.connection.get<{ count: number }>(
        'SELECT COUNT(*) AS count FROM registered_repositories'
      )?.count
    ).toBe(0);
  });
});

describe('copies of one provider PR under two repository names', () => {
  const fork = 'https://github.com/forkuser/repo';
  const [renamed, current] = ['https://github.com/old-org/old', 'https://github.com/new-org/new'];

  async function openStore() {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    for (const url of [fork, renamed, current]) store.registerRepository(url);
    const save = (repositoryUrl: string, number: number, overrides: Partial<PullRequest> = {}) =>
      store.savePullRequest(
        pullRequestFixture({
          url: `${repositoryUrl}/pull/${number}`,
          // The provider may spell its own page differently between responses.
          webUrl: `https://github.com/${repositoryUrl === current ? 'New-Org/New' : 'new-org/new'}/pull/${number}`,
          repositoryUrl,
          headRepositoryUrl: fork,
          identifier: `#${number}`,
          createdAt: `2026-01-0${number}T00:00:00.000Z`,
          ...overrides,
        })
      );
    const list = (repositoryUrls: string[], status: 'all' | 'open' | 'not-open' = 'all') =>
      store
        .listPullRequests({ repositoryUrls, cursor: null, limit: 50, filters: { status } })
        .prs.map((pr) => pr.url);
    return { store, save, list };
  }

  it.each([1, 2, 3])('pages through each PR once, %i at a time', async (limit) => {
    const { store, save } = await openStore();
    for (const number of [1, 2, 3, 4, 5]) for (const url of [renamed, current]) save(url, number);
    const seen: (string | null)[] = [];
    let cursor: string | null = null;
    do {
      const page = store.listPullRequests({ repositoryUrls: [fork], cursor, limit });
      expect(page.prs.length).toBeGreaterThan(0);
      seen.push(...page.prs.map((pr) => pr.identifier));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['#5', '#4', '#3', '#2', '#1']);
  });

  it('keeps the row of the repository that was asked for', async () => {
    const { store, save, list } = await openStore();
    save(renamed, 1);
    save(current, 1, { updatedAt: '2026-02-01T00:00:00.000Z' });
    expect(list([renamed])).toEqual([`${renamed}/pull/1`]);
    expect(list([fork, renamed])).toEqual([`${renamed}/pull/1`]);
    expect(list([current])).toEqual([`${current}/pull/1`]);
    expect(store.getPullRequestsForBranch(renamed, 'feature')).toMatchObject([
      { url: `${renamed}/pull/1` },
    ]);
  });

  it('shows the newest copy only, so a stale one is not listed under its old status', async () => {
    const { store, save, list } = await openStore();
    // The stale copy was read in detail; the newer one comes from an inventory without details.
    save(renamed, 1, { status: 'open', metadataFetchedAt: 100 });
    save(current, 1, { status: 'merged', updatedAt: '2026-02-01T00:00:00.000Z' });
    expect(list([fork], 'open')).toEqual([]);
    expect(list([fork], 'not-open')).toEqual([`${current}/pull/1`]);
    expect(store.getPullRequestsForBranch(fork, 'feature')).toMatchObject([
      { url: `${current}/pull/1`, status: 'merged' },
    ]);
  });

  it('never merges PRs whose provider page is unknown', async () => {
    const { store, save, list } = await openStore();
    save(renamed, 1, { webUrl: undefined });
    save(current, 1, { webUrl: undefined });
    expect(list([fork])).toHaveLength(2);
    expect(store.getPullRequestsForBranch(fork, 'feature')).toHaveLength(2);
  });
});

describe('PullRequestStore', () => {
  it('finds GitLab merge requests by IID while keeping their web URL as the cache key', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const repositoryUrl = 'https://gitlab.com/acme/platform/app';
    const url = `${repositoryUrl}/-/merge_requests/42`;
    store.registerRepository(repositoryUrl);
    store.savePullRequest(
      pullRequestFixture({ repositoryUrl, url, provider: 'gitlab', identifier: '!42' })
    );
    expect(store.getPullRequestByNumber(repositoryUrl, 42)?.url).toBe(url);
    expect(store.getOpenPullRequestNumbers(repositoryUrl)).toContain(42);
  });

  it('keeps an MR with an unknown source visible without matching the target branch', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const repositoryUrl = 'https://gitlab.com/acme/app';
    const mr = pullRequestFixture({
      repositoryUrl,
      url: `${repositoryUrl}/-/merge_requests/42`,
      provider: 'gitlab',
      identifier: '!42',
      headRepositoryUrl: '',
      headRefName: 'feature',
    });
    store.registerRepository(repositoryUrl);
    store.savePullRequest(mr);
    expect(store.getPullRequestByNumber(repositoryUrl, 42)?.url).toBe(mr.url);
    expect(store.getPullRequestsForHead(repositoryUrl, repositoryUrl, 'feature')).toEqual([]);
  });

  it('commits check observations only for the current head, including empty results', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const pr = pullRequestFixture();
    store.registerRepository(pr.repositoryUrl);
    store.savePullRequest(pr);
    expect(store.replaceChecksForHead(pr.url, 'head', [], 100)).toBe(true);
    expect(store.getPullRequestByUrl(pr.url)?.checksFetchedAt).toBe(100);
    store.savePullRequest({ ...pr, headRefOid: 'next' });
    expect(store.replaceChecksForHead(pr.url, 'head', [], 200)).toBe(false);
    expect(store.getPullRequestByUrl(pr.url)?.checksFetchedAt).toBeNull();
    expect(store.replaceChecksForHead(pr.url, 'next', [], 300)).toBe(true);
    expect(store.getPullRequestByUrl(pr.url)?.checksFetchedAt).toBe(300);
  });

  it('rolls back comments and their freshness together on failed application', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const pr = pullRequestFixture();
    store.registerRepository(pr.repositoryUrl);
    store.savePullRequest(pr);
    const first = pullRequestCommentFixture();
    store.saveCommentObservation(pr.url, [first], 100);
    const invalid = pullRequestCommentFixture({ id: 'duplicate', body: 'Replacement' });
    expect(() => store.saveCommentObservation(pr.url, [invalid, invalid], 200)).toThrow();
    expect(store.getComments(pr.url)).toEqual([first]);
    expect(store.getCommentState(pr.url)?.lastFetchedAt).toBe(100);
    store.saveCommentObservation(pr.url, [], 300);
    expect(store.getComments(pr.url)).toEqual([]);
    expect(store.getCommentState(pr.url)?.lastFetchedAt).toBe(300);
  });

  it('lists, searches, filters, and paginates assembled pull requests', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const repositoryUrl = 'https://github.com/emdash/emdash';
    store.registerRepository(repositoryUrl);
    store.savePullRequest(pullRequestFixture({ url: `${repositoryUrl}/pull/1`, title: 'Alpha' }));
    store.savePullRequest(
      pullRequestFixture({
        url: `${repositoryUrl}/pull/2`,
        identifier: '#2',
        title: 'Beta feature',
        labels: [{ name: 'feature', color: '00ff00' }],
      })
    );

    const first = store.listPullRequests({
      repositoryUrls: [repositoryUrl],
      cursor: null,
      limit: 1,
      sort: 'oldest',
    });
    expect(first.prs).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = store.listPullRequests({
      repositoryUrls: [repositoryUrl],
      cursor: first.nextCursor,
      limit: 1,
    });
    expect(second.prs).toHaveLength(1);
    const filtered = store.listPullRequests({
      repositoryUrls: [repositoryUrl],
      cursor: null,
      limit: 10,
      searchQuery: 'Beta',
      filters: { labelNames: ['feature'] },
    });
    expect(filtered.prs.map((pr) => pr.title)).toEqual(['Beta feature']);
    expect(filtered.prs[0]?.author?.userName).toBe('octocat');
    expect(store.getFilterOptions([repositoryUrl]).labels).toEqual([
      { name: 'feature', color: '00ff00' },
    ]);
  });

  it('cascades sync cursors when a repository is unregistered', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const repositoryUrl = 'https://github.com/emdash/emdash';
    store.registerRepository(repositoryUrl);
    store.setCursor(repositoryUrl, 'full', {
      lastUpdatedAt: new Date(0).toISOString(),
      done: true,
    });
    store.unregisterRepository(repositoryUrl);
    expect(
      handle.connection.get<{ count: number }>('SELECT COUNT(*) AS count FROM sync_cursors')?.count
    ).toBe(0);
  });

  it('keeps fork pull requests reachable from another registered repository', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const baseRepositoryUrl = 'https://github.com/emdash/emdash';
    const headRepositoryUrl = 'https://github.com/contributor/emdash';
    store.registerRepository(baseRepositoryUrl);
    store.registerRepository(headRepositoryUrl);
    store.savePullRequest(
      pullRequestFixture({
        repositoryUrl: baseRepositoryUrl,
        headRepositoryUrl,
      })
    );

    store.unregisterRepository(baseRepositoryUrl);
    expect(
      handle.connection.get<{ count: number }>('SELECT COUNT(*) AS count FROM pull_requests')?.count
    ).toBe(1);
    expect(
      handle.connection.get<{ count: number }>('SELECT COUNT(*) AS count FROM pull_request_users')
        ?.count
    ).toBe(1);

    store.unregisterRepository(headRepositoryUrl);
    expect(
      handle.connection.get<{ count: number }>('SELECT COUNT(*) AS count FROM pull_requests')?.count
    ).toBe(0);
    expect(
      handle.connection.get<{ count: number }>('SELECT COUNT(*) AS count FROM pull_request_users')
        ?.count
    ).toBe(0);
  });

  it('matches checkout pull requests by exact base, head repository, and head ref', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const baseRepositoryUrl = 'https://github.com/emdash/emdash';
    const forkRepositoryUrl = 'https://github.com/contributor/emdash';
    store.registerRepository(baseRepositoryUrl);
    const forkPr = store.savePullRequest(
      pullRequestFixture({
        repositoryUrl: baseRepositoryUrl,
        headRepositoryUrl: forkRepositoryUrl,
        headRefName: 'main',
      })
    );

    expect(store.getPullRequestsForHead(baseRepositoryUrl, baseRepositoryUrl, 'main')).toEqual([]);
    expect(store.getPullRequestsForHead(baseRepositoryUrl, forkRepositoryUrl, 'main')).toEqual([
      forkPr,
    ]);
  });

  it('prunes orphan users when old pull requests are archived', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const repositoryUrl = 'https://github.com/emdash/emdash';
    store.registerRepository(repositoryUrl);
    store.savePullRequest(
      pullRequestFixture({
        status: 'closed',
        updatedAt: '2020-01-01T00:00:00.000Z',
      })
    );

    store.archiveOldPullRequests(repositoryUrl, '2021-01-01T00:00:00.000Z');

    expect(
      handle.connection.get<{ count: number }>('SELECT COUNT(*) AS count FROM pull_request_users')
        ?.count
    ).toBe(0);
  });

  it('persists and replaces comments and their ETag state', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const pullRequest = pullRequestFixture();
    store.registerRepository(pullRequest.repositoryUrl);
    store.savePullRequest(pullRequest);

    store.saveCommentObservation(
      pullRequest.url,
      [
        pullRequestCommentFixture({ id: 'issue-comment:1', pullRequestUrl: pullRequest.url }),
        pullRequestCommentFixture({
          id: 'review-comment:2',
          pullRequestUrl: pullRequest.url,
          body: 'Inline feedback',
          path: 'src/index.ts',
          line: 42,
          isOutdated: true,
        }),
      ],
      Date.now()
    );
    store.setCommentState(pullRequest.url, '"etag-1"');

    expect(store.getComments(pullRequest.url)).toMatchObject([
      { id: 'issue-comment:1', author: { userId: 'commenter' } },
      {
        id: 'review-comment:2',
        body: 'Inline feedback',
        path: 'src/index.ts',
        line: 42,
        isOutdated: true,
      },
    ]);
    expect(store.getCommentState(pullRequest.url)).toMatchObject({ etag: '"etag-1"' });

    store.saveCommentObservation(
      pullRequest.url,
      [
        pullRequestCommentFixture({
          id: 'review:3',
          pullRequestUrl: pullRequest.url,
          body: 'Replacement',
        }),
      ],
      Date.now()
    );
    store.setCommentState(pullRequest.url, '"etag-2"');

    expect(store.getComments(pullRequest.url).map((comment) => comment.id)).toEqual(['review:3']);
    expect(store.getCommentState(pullRequest.url)).toMatchObject({ etag: '"etag-2"' });
  });

  it('cascades comment data and preserves referenced comment authors during pruning', async () => {
    const handle = await pullRequestSqliteStore.openTemp();
    cleanups.push(() => handle.close());
    const store = new PullRequestStore(handle);
    const repositoryUrl = 'https://github.com/emdash/emdash';
    const cachedPullRequest = pullRequestFixture({
      url: `${repositoryUrl}/pull/1`,
      author: null,
    });
    store.registerRepository(repositoryUrl);
    store.savePullRequest(cachedPullRequest);
    store.saveCommentObservation(
      cachedPullRequest.url,
      [pullRequestCommentFixture({ pullRequestUrl: cachedPullRequest.url })],
      Date.now()
    );
    store.setCommentState(cachedPullRequest.url, '"etag"');
    store.savePullRequest(
      pullRequestFixture({
        url: `${repositoryUrl}/pull/2`,
        status: 'closed',
        updatedAt: '2020-01-01T00:00:00.000Z',
      })
    );

    store.archiveOldPullRequests(repositoryUrl, '2021-01-01T00:00:00.000Z');

    expect(store.getComments(cachedPullRequest.url)).toHaveLength(1);
    expect(
      handle.connection.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM pull_request_users WHERE user_id = 'commenter'"
      )?.count
    ).toBe(1);

    store.savePullRequest({
      ...cachedPullRequest,
      status: 'closed',
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    store.archiveOldPullRequests(repositoryUrl, '2021-01-01T00:00:00.000Z');

    expect(store.getComments(cachedPullRequest.url)).toEqual([]);
    expect(store.getCommentState(cachedPullRequest.url)).toBeNull();
    expect(
      handle.connection.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM pull_request_users WHERE user_id = 'commenter'"
      )?.count
    ).toBe(0);
  });
});

function pullRequestFixture(overrides: Partial<PullRequest> = {}): PullRequest {
  const repositoryUrl = 'https://github.com/emdash/emdash';
  return {
    url: `${repositoryUrl}/pull/1`,
    provider: 'github',
    repositoryUrl,
    baseRefName: 'main',
    baseRefOid: 'base',
    headRepositoryUrl: repositoryUrl,
    headRefName: 'feature',
    headRefOid: 'head',
    identifier: '#1',
    title: 'Feature',
    description: null,
    status: 'open',
    isDraft: false,
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    commitCount: 1,
    mergeableStatus: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    author: {
      userId: '1',
      userName: 'octocat',
      displayName: 'Octocat',
      avatarUrl: null,
      url: null,
      userUpdatedAt: null,
      userCreatedAt: null,
    },
    labels: [],
    assignees: [],
    checks: [],
    ...overrides,
  };
}

function pullRequestCommentFixture(
  overrides: Partial<PullRequestComment> = {}
): PullRequestComment {
  return {
    id: 'issue-comment:1',
    pullRequestUrl: 'https://github.com/emdash/emdash/pull/1',
    kind: 'issue',
    body: 'Looks good',
    url: 'https://github.com/emdash/emdash/pull/1#issuecomment-1',
    author: {
      userId: 'commenter',
      userName: 'reviewer',
      displayName: 'Reviewer',
      avatarUrl: null,
      url: null,
      userUpdatedAt: null,
      userCreatedAt: null,
    },
    path: null,
    line: null,
    isResolved: false,
    isOutdated: false,
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
    ...overrides,
  };
}
