/**
 * Property test for Jira issue search.
 *
 * Law: for every search term (quotes, backslashes, JQL keywords, unicode, any single line), the
 * JQL sent to Jira is the fixed search template whose string literals each decode back to
 * exactly the trimmed term: the term can never end its literal early or add JQL of its own.
 *
 * Guards:
 * - 2c862813c7 fix(jira): migrate issue search to enhanced jql (#2313): backslashes were not
 *   escaped, so a term ending in `\` broke out of its string literal.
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

const search = vi.fn(async (_input: { jql: string }) => ({ issues: [] }));
vi.mocked(jiraClient.createJiraClient).mockReturnValue({
  issueSearch: { searchForIssuesUsingJqlEnhancedSearchPost: search },
} as unknown as JiraClient);

const log: Logger = {
  level: 'info',
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => log,
};
const host: ConnectedIntegrationHostContext = {
  log,
  credentials: { siteUrl: 'https://example.atlassian.net', email: 'u@example.com', apiToken: 't' },
};

/** Splits JQL into code outside string literals and the decoded literals, or null if malformed. */
function readJql(jql: string): { code: string; literals: string[] } | null {
  let code = '';
  const literals: string[] = [];
  for (let i = 0; i < jql.length; i++) {
    if (jql[i] !== '"') {
      code += jql[i];
      continue;
    }
    let value = '';
    for (i++; i < jql.length && jql[i] !== '"'; i++) {
      if (jql[i] === '\\') {
        i++;
        if (i >= jql.length) return null;
      }
      value += jql[i];
    }
    if (i >= jql.length) return null;
    literals.push(value);
    code += '""';
  }
  return { code, literals };
}

const term = fc
  .oneof(
    fc.string({ unit: 'grapheme', minLength: 1, maxLength: 12 }),
    fc
      .array(fc.constantFrom('\\', '"', 'a', ' ', 'OR', 'ORDER BY', 'key', '=', 'PROJ-12'), {
        minLength: 1,
        maxLength: 6,
      })
      .map((parts) => parts.join(''))
  )
  .filter((t) => !/[\r\n]/.test(t) && t.trim().length > 0);

const issues = provider.behavior.issues!;

describe('Jira issue search', () => {
  it('sends the term only inside string literals that decode back to it', async () => {
    await fc.assert(
      fc.asyncProperty(term, async (raw) => {
        search.mockClear();
        const result = await issues.searchIssues(host, { searchTerm: raw, limit: 20 });
        expect(result.success).toBe(true);
        const jql = search.mock.calls[0]![0].jql;
        const read = readJql(jql);
        expect(read).not.toBeNull();
        expect(read!.literals.every((literal) => literal === raw.trim())).toBe(true);
        expect([
          'text ~ "" ORDER BY updated DESC',
          '(key = "" OR text ~ "") ORDER BY updated DESC',
        ]).toContain(read!.code);
      })
    );
  });
});
