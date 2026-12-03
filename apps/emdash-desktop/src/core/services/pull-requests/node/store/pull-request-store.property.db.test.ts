/**
 * Property tests for listing cached pull requests (real SQLite, `main-db` project; the
 * `.db.test.ts` suffix is what puts the file in that project).
 *
 * Laws, for every set of cached pull requests (titles, identifiers and head branch names from
 * a small alphabet with case variants, `-` and `_`, ties on creation time):
 * 1. Search: for every pull request p and every non-empty substring s of its title,
 *    identifier or head branch name, searching for s lists p.
 * 2. Pages: for every page size and sort, following `nextCursor` from the first page lists
 *    every pull request exactly once, in the same order as one large page.
 *
 * Guards:
 * - 9ccd36310c fix(pull-requests): search cached prs by branch name (#2315).
 */
import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PullRequestStore } from './pull-request-store';
import { pullRequestSqliteStore } from './store';

// Real SQLite per run: the time limit follows the configured run count (agents/workflows/testing.md).
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = { interruptAfterTimeLimit: timeout * 0.8, markInterruptAsFailure: true };

// Always holds a non-space character, so every field has a searchable substring.
const text = fc
  .tuple(
    fc.array(fc.constantFrom('a', 'B', 'c', '-', '_', ' ', 'x'), { maxLength: 5 }),
    fc.constantFrom('a', 'B', 'c', '-', '_', 'x'),
    fc.nat(5)
  )
  .map(([chars, solid, at]) => {
    const all = [...chars];
    all.splice(Math.min(at, all.length), 0, solid);
    return all.join('');
  });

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
    // Keep the shared database small so run time stays linear in the run count.
    store.unregisterRepository(repo);
  }
}

const substringOf = (value: string) =>
  fc
    .tuple(fc.nat(value.length - 1), fc.nat(value.length - 1))
    .map(([a, b]) => value.slice(Math.min(a, b), Math.max(a, b) + 1))
    .filter((s) => s.trim().length > 0);

describe('PullRequestStore.listPullRequests', () => {
  it(
    'finds a pull request by any substring of its title, identifier or branch',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          prs.chain((list) =>
            fc.tuple(
              fc.constant(list),
              fc.nat(list.length - 1).chain((i) => {
                const p = list[i]!;
                return fc.tuple(
                  fc.constant(p.number),
                  fc.oneof(
                    substringOf(p.title),
                    substringOf(`#${p.number}`),
                    substringOf(p.headRefName)
                  )
                );
              })
            )
          ),
          async ([list, [number, query]]) => {
            withStore((store, repo) => {
              for (const p of list) store.savePullRequest(fixture(repo, p));
              const { prs: found } = store.listPullRequests({
                repositoryUrls: [repo],
                cursor: null,
                limit: 200,
                searchQuery: query,
              });
              expect(found.map((pr) => pr.url)).toContain(`${repo}/pull/${number}`);
            });
          }
        ),
        interrupt
      );
    },
    timeout
  );

  it(
    'lists every pull request once across pages',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          prs,
          fc.integer({ min: 1, max: 4 }),
          fc.constantFrom<'newest' | 'oldest' | 'recently-updated'>(
            'newest',
            'oldest',
            'recently-updated'
          ),
          async (list, limit, sort) => {
            withStore((store, repo) => {
              for (const p of list) store.savePullRequest(fixture(repo, p));
              const base = { repositoryUrls: [repo], sort };
              const all = store
                .listPullRequests({ ...base, cursor: null, limit: 200 })
                .prs.map((pr) => pr.url);
              const paged: string[] = [];
              let cursor: string | null = null;
              for (let page = 0; page <= list.length; page++) {
                const result = store.listPullRequests({ ...base, cursor, limit });
                paged.push(...result.prs.map((pr) => pr.url));
                cursor = result.nextCursor;
                if (cursor === null) break;
              }
              expect(cursor).toBeNull();
              expect(paged).toEqual(all);
              expect(new Set(all).size).toBe(list.length);
            });
          }
        ),
        interrupt
      );
    },
    timeout
  );
});
