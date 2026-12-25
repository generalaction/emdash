/**
 * Property test for Jira issue descriptions handed to agents.
 *
 * Law: for every Atlassian document (paragraphs, headings, bullet and ordered lists with nested
 * lists, any text, mentions and line breaks), the issue description is exactly the document's
 * text in document order: the inline nodes of one block joined directly, blocks separated by one
 * newline at every level. No text is dropped, reordered or altered.
 *
 * Guards:
 * - 484974dd66 fix(jira): include issue description in linked Jira context (#822).
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { JiraIssue } from '../../../integrations/impl/jira/types';
import { toIssueData } from './mapper';

type Adf = { type: string; text?: string; attrs?: { text: string }; content?: Adf[] };

const text = fc
  .string({ unit: 'grapheme', minLength: 1, maxLength: 8 })
  .map((t): Adf => ({ type: 'text', text: t }));
const mention = fc
  .constantFrom('@Alice', '@Bob')
  .map((t): Adf => ({ type: 'mention', attrs: { text: t } }));
const hardBreak = fc.constant<Adf>({ type: 'hardBreak' });
const inline = fc.array(fc.oneof(text, mention, hardBreak), { minLength: 1, maxLength: 3 });
const paragraph = inline.map((content): Adf => ({ type: 'paragraph', content }));
const heading = inline.map((content): Adf => ({ type: 'heading', content }));
const list = fc
  .tuple(
    fc.constantFrom('bulletList', 'orderedList'),
    fc.array(fc.tuple(paragraph, fc.option(paragraph)), { minLength: 1, maxLength: 3 })
  )
  .map(([type, items]): Adf => ({
    type,
    content: items.map(([p, nested]) => ({
      type: 'listItem',
      content: nested ? [p, { type, content: [{ type: 'listItem', content: [nested] }] }] : [p],
    })),
  }));
const doc = fc
  .array(fc.oneof(paragraph, heading, list), { minLength: 1, maxLength: 4 })
  .map((content): Adf => ({ type: 'doc', content }));

/** The expected plain text: inline nodes joined, blocks and list items on their own lines. */
function plain(node: Adf): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'mention') return node.attrs?.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  const parts = (node.content ?? []).map(plain);
  return ['paragraph', 'heading'].includes(node.type) ? parts.join('') : parts.join('\n');
}

function issue(description: Adf): JiraIssue {
  return {
    id: '1',
    key: 'PROJ-1',
    fields: {
      summary: 's',
      description,
      updated: null,
      project: null,
      status: null,
      assignee: null,
    },
  } as unknown as JiraIssue;
}

describe('Jira issue description', () => {
  it('is the document text in order', () => {
    fc.assert(
      fc.property(doc, (d) => {
        expect(toIssueData(issue(d), 'https://x.atlassian.net').description).toBe(plain(d));
      })
    );
  });
});
