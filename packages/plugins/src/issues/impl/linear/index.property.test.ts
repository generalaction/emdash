/**
 * Property test for listing Linear issues, against a fake Linear server that applies the
 * query's own `orderBy` and state-type filter.
 *
 * Law: for every set of issues (any state types and update times) and every limit, listIssues
 * returns the most recently updated issues first, never a completed or canceled one, and never more than
 * the limit; issues come back in the server's order.
 *
 * Guards:
 * - 195df73c5e fix(linear): hide canceled issues from the issue list (#3621).
 * - b17730a176 fix(linear): enforce recent-first issue sorting (#1290).
 * - 016cc6faa4 fix(linear): exclude done/completed/canceled issues from lists (#118), as moved to
 *   a server-side filter by 316d164b0f (#870).
 * - d50923d342 fix(linear): fetch up to 50 (#142): with no limit, 50 issues are requested; any
 *   given limit is clamped to 1..200.
 */
import type { Logger } from '@emdash/shared/logger';
import type * as LinearSdk from '@linear/sdk';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectedIntegrationHostContext } from '../../../integrations/host';
import { provider } from './index';

const { rawRequest } = vi.hoisted(() => ({ rawRequest: vi.fn() }));

vi.mock('@linear/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof LinearSdk>();
  return {
    ...actual,
    LinearClient: class {
      client = { rawRequest };
    },
  };
});

const log: Logger = {
  level: 'info',
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => log,
};
const host: ConnectedIntegrationHostContext = { log, credentials: { apiKey: 'lin_api_test' } };

type Node = ReturnType<typeof node>;
function node(i: number, type: string, updatedAt: string) {
  return {
    id: `issue-${i}`,
    identifier: `GEN-${i}`,
    title: `Issue ${i}`,
    description: null,
    url: `https://linear.app/x/issue/GEN-${i}`,
    branchName: `gen-${i}`,
    state: { name: type, type, color: '#aaa' },
    team: { name: 'General', key: 'GEN' },
    project: null,
    assignee: null,
    updatedAt,
  };
}

/** A Linear server that honours the `issues(...)` arguments it is sent. */
function serve(all: Node[]) {
  rawRequest.mockImplementation(async (query: string, variables: { limit: number }) => {
    const excluded = /type:\s*\{\s*nin:\s*\[([^\]]*)\]/.exec(query)?.[1]?.match(/"([^"]+)"/g) ?? [];
    const names = excluded.map((quoted) => quoted.slice(1, -1));
    let nodes = all.filter((n) => !names.includes(n.state.type));
    if (/orderBy:\s*updatedAt/.test(query)) {
      nodes = [...nodes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
    return { data: { issues: { nodes: nodes.slice(0, variables.limit) } } };
  });
}

const issuesArb = fc
  .array(
    fc.tuple(
      fc.constantFrom('triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'),
      fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 })
    ),
    { maxLength: 12 }
  )
  .map((items) => items.map(([type, ms], i) => node(i, type, new Date(ms).toISOString())));

const issues = provider.behavior.issues!;

describe('Linear listIssues', () => {
  it('lists open issues most recently updated first, within the limit', async () => {
    await fc.assert(
      fc.asyncProperty(issuesArb, fc.integer({ min: 1, max: 15 }), async (all, limit) => {
        serve(all);
        const result = await issues.listIssues(host, { limit });
        expect(result.success).toBe(true);
        if (!result.success) return;
        const listed = result.data.map((issue) => issue.identifier);
        const expected = all
          .filter((n) => n.state.type !== 'completed' && n.state.type !== 'canceled')
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .slice(0, limit)
          .map((n) => n.identifier);
        expect(listed).toEqual(expected);
      })
    );
  });

  it('requests 50 issues by default and clamps any given limit to 1..200', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant(undefined),
          fc.integer({ min: -10, max: 400 }),
          fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY)
        ),
        async (limit) => {
          serve([]);
          rawRequest.mockClear();
          await issues.listIssues(host, { limit } as Parameters<typeof issues.listIssues>[1]);
          const requested = (rawRequest.mock.calls[0]![1] as { limit: number }).limit;
          const expected =
            limit === undefined || !Number.isFinite(limit) ? 50 : Math.max(1, Math.min(limit, 200));
          expect(requested).toBe(expected);
        }
      )
    );
  });
});
