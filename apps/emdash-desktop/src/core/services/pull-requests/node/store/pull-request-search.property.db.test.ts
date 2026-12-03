/**
 * Property test: searching cached pull requests treats the search text literally (real SQLite,
 * `main-db` project).
 *
 * Law: for every set of cached pull requests and every non-blank search text over an alphabet that
 * includes the LIKE wildcards `_` and `%` and the escape character `\`, the search lists exactly
 * the pull requests whose title, `#number` or head branch contains the text (ASCII
 * case-insensitively).
 *
 * Guards:
 * - d195529289 fix(pull-requests): match _ and % literally in pull request search: `_` and `%` in
 *   the search text acted as wildcards, so searching `feat_x` also listed `feat-x`.
 */
import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PullRequestStore } from './pull-request-store';
import { pullRequestSqliteStore } from './store';

const text = fc
  .array(fc.constantFrom('a', 'B', 'c', '-', '_', '%', '\\', ' ', 'x'), {
    minLength: 1,
    maxLength: 6,
  })
  .map((chars) => chars.join(''));

const prs = fc.uniqueArray(
  fc.record({
    number: fc.integer({ min: 1, max: 60 }),
    title: text,
    headRefName: text,
    day: fc.integer({ min: 1, max: 3 }),
    updatedDay: fc.integer({ min: 4, max: 6 }),
  }),
  { minLength: 1, maxLength: 8, selector: (p) => p.number }
);

function fixture(
  repo: string,
  p: {
    number: number;
    title: string;
    headRefName: string;
    day: number;
    updatedDay: number;
  }
): PullRequest {
  return {
    url: `${repo}/pull/${p.number}`,
    provider: 'github',
    repositoryUrl: repo,
    baseRefName: 'main',
    baseRefOid: 'base',
    headRepositoryUrl: repo,
    headRefName: p.headRefName,
    headRefOid: 'head',
    identifier: `#${p.number}`,
    title: p.title,
    description: null,
    status: 'open',
    isDraft: false,
    additions: 0,
    deletions: 0,
    changedFiles: 0,
    commitCount: 1,
    mergeableStatus: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    createdAt: `2026-01-0${p.day}T00:00:00.000Z`,
    updatedAt: `2026-01-0${p.updatedDay}T00:00:00.000Z`,
    author: null,
    labels: [],
    assignees: [],
    checks: [],
  } as unknown as PullRequest;
}

// One database for the file; each run gets its own repository so runs never see each other.
let handle: Awaited<ReturnType<typeof pullRequestSqliteStore.openTemp>>;
let runs = 0;
beforeAll(async () => {
  handle = await pullRequestSqliteStore.openTemp();
});
afterAll(() => handle.close());

function withStore<T>(work: (store: PullRequestStore, repo: string) => T): T {
  const repo = `https://github.com/emdash/run-${runs++}`;
  const store = new PullRequestStore(handle);
  store.registerRepository(repo);
  try {
    return work(store, repo);
  } finally {
    // Also deletes the run's pull requests, so the shared database stays small.
    store.unregisterRepository(repo);
  }
}

// Real SQLite per run: the time limit follows the configured run count
// (agents/workflows/testing.md).
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('PullRequestStore.listPullRequests search', () => {
  it(
    'lists exactly the pull requests whose title, number or branch contains the query',
    () => {
      fc.assert(
        fc.property(
          prs,
          text.filter((q) => q.trim().length > 0),
          (list, query) => {
            withStore((store, repo) => {
              for (const p of list) store.savePullRequest(fixture(repo, p));
              const { prs: found } = store.listPullRequests({
                repositoryUrls: [repo],
                cursor: null,
                limit: 200,
                searchQuery: query,
              });
              const q = query.trim().toLowerCase();
              const contains = (p: { title: string; headRefName: string; number: number }) =>
                [p.title, `#${p.number}`, p.headRefName].some((f) => f.toLowerCase().includes(q));
              const expected = list.filter(contains).map((p) => `${repo}/pull/${p.number}`);
              expect(found.map((pr) => pr.url).sort()).toEqual(expected.sort());
            });
          }
        ),
        { interruptAfterTimeLimit: timeout * 0.8, markInterruptAsFailure: true }
      );
    },
    timeout
  );
});
