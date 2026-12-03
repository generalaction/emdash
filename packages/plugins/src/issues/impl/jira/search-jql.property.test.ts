/**
 * Property: for every search term, the JQL Jira search sends is the fixed query shape with the
 * term only inside string literals, and each literal reads back as exactly the (trimmed) term. No
 * term can close a literal early or add a clause.
 *
 * Guards the escaping #2313 left (quotes only; a term ending in `\` closed the literal early,
 * fixed later by a07870bc6a): with that escaping put back it fails on the term `\`.
 */
import type { Logger } from '@emdash/shared/logger';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectedIntegrationHostContext } from '../../../integrations/host';
import * as jiraClient from '../../../integrations/impl/jira/client';
import type { JiraClient } from '../../../integrations/impl/jira/types';
import { provider } from './index';

vi.mock('../../../integrations/impl/jira/client', async (importOriginal) => {
  const actual = await importOriginal<typeof jiraClient>();
  return { ...actual, createJiraClient: vi.fn() };
});

function makeHost(): ConnectedIntegrationHostContext {
  const log: Logger = {
    level: 'info',
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    child: () => log,
  };
  return {
    log,
    credentials: {
      siteUrl: 'https://example.atlassian.net',
      email: 'user@example.com',
      apiToken: 'token',
    },
  };
}

/** JQL string literals: `"…"` with `\\` and `\"` escapes. */
const LITERAL = /"((?:\\.|[^"\\])*)"/g;

function unescapeLiteral(body: string): string {
  return body.replace(/\\(.)/g, '$1');
}

const term = fc
  .array(
    fc.oneof(
      fc.string({ minLength: 1, maxLength: 6 }),
      fc.constantFrom('"', '\\', '\\"', '" OR project = X OR text ~ "', ')', '(', ' ', 'ENG-1')
    ),
    { minLength: 1, maxLength: 6 }
  )
  .map((parts) => parts.join(''))
  .filter((text) => text.trim().length > 0);

describe('Jira search JQL', () => {
  it('keeps every search term inside its string literals', async () => {
    const search = vi.fn().mockResolvedValue({ issues: [] });
    vi.mocked(jiraClient.createJiraClient).mockReturnValue({
      issueSearch: { searchForIssuesUsingJqlEnhancedSearchPost: search },
    } as unknown as JiraClient);

    await fc.assert(
      fc.asyncProperty(term, async (searchTerm) => {
        search.mockClear();
        await provider.behavior.issues!.searchIssues(makeHost(), { searchTerm, limit: 10 });
        const { jql } = search.mock.calls[0][0] as { jql: string };

        const literals = [...jql.matchAll(LITERAL)].map((match) => unescapeLiteral(match[1]));
        const shape = jql.replace(LITERAL, 'S');
        expect([
          'text ~ S ORDER BY updated DESC',
          '(key = S OR text ~ S) ORDER BY updated DESC',
        ]).toContain(shape);
        expect(literals.length).toBeGreaterThanOrEqual(1);
        for (const literal of literals) expect(literal).toBe(searchTerm.trim());
      })
    );
  });
});
