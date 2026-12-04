/**
 * Property test for finding a task's pull request by its exact head (real SQLite, `main-db`).
 *
 * Law: for every cache of pull requests on a base repository (heads in the base repository or
 * in forks, branch names shared across heads, PRs of other base repositories), looking up a head
 * (repository, branch) returns exactly the cached PRs of that base repository whose head
 * repository and head branch are both that head, newest first; never a PR from another head
 * repository or of another branch with a related name.
 *
 * This law guards no past fix by itself: the fix for #3018/#3023 changed which lookup the
 * coordinator calls (see task-pr-sync-coordinator.property.test.ts); it pins the store's side of
 * that contract.
 */
import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PullRequestStore } from './pull-request-store';
import { pullRequestSqliteStore } from './store';

// Slow property: the time limit follows agents/workflows/testing.md.
const timeoutMs = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

let handle: Awaited<ReturnType<typeof pullRequestSqliteStore.openTemp>>;
let runs = 0;
beforeAll(async () => {
  handle = await pullRequestSqliteStore.openTemp();
});
afterAll(() => handle.close());

type Spec = { number: number; base: number; head: number; ref: string; day: number };

const BRANCHES = ['main', 'feature', 'feature/x', 'Feature', 'feature-x'];
const spec = fc.record({
  number: fc.integer({ min: 1, max: 80 }),
  base: fc.integer({ min: 0, max: 1 }),
  head: fc.integer({ min: 0, max: 2 }),
  ref: fc.constantFrom(...BRANCHES),
  day: fc.integer({ min: 1, max: 9 }),
});

function pr(urls: string[], s: Spec): PullRequest {
  const base = urls[s.base]!;
  return {
    url: `${base}/pull/${s.number}`,
    provider: 'github',
    repositoryUrl: base,
    baseRefName: 'main',
    baseRefOid: 'b',
    headRepositoryUrl: urls[s.head]!,
    headRefName: s.ref,
    headRefOid: 'h',
    identifier: `#${s.number}`,
    title: `PR ${s.number}`,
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
    createdAt: `2026-01-0${s.day}T00:00:00.000Z`,
    updatedAt: `2026-01-0${s.day}T00:00:00.000Z`,
    author: null,
    labels: [],
    assignees: [],
    checks: [],
  } as unknown as PullRequest;
}

describe('PullRequestStore.getPullRequestsForHead', () => {
  it(
    'returns exactly the PRs with that head repository and branch',
    () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(spec, { maxLength: 10, selector: (s) => `${s.base}:${s.number}` }),
          fc.integer({ min: 0, max: 2 }),
          fc.constantFrom(...BRANCHES),
          (specs, head, ref) => {
            const run = runs++;
            // 0 and 1: base repositories; 2: a fork.
            const urls = [
              `https://github.com/o/base-${run}`,
              `https://github.com/o/other-${run}`,
              `https://github.com/fork/base-${run}`,
            ];
            const store = new PullRequestStore(handle);
            store.registerRepository(urls[0]!);
            store.registerRepository(urls[1]!);
            try {
              for (const s of specs) store.savePullRequest(pr(urls, s));
              const found = store.getPullRequestsForHead(urls[0]!, urls[head]!, ref);
              const expected = specs
                .filter((s) => s.base === 0 && s.head === head && s.ref === ref)
                .map((s) => `${urls[0]}/pull/${s.number}`);
              expect(found.map((p) => p.url).sort()).toEqual(expected.sort());
              const days = found.map((p) => p.createdAt);
              expect([...days].sort().reverse()).toEqual(days);
            } finally {
              store.unregisterRepository(urls[0]!);
              store.unregisterRepository(urls[1]!);
            }
          }
        ),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );
});
