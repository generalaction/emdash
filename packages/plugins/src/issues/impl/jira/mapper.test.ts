import { describe, expect, it } from 'vitest';
import type { JiraIssue } from '../../../integrations/impl/jira/types';
import { toIssueData } from './mapper';

function makeIssue(assignee: JiraIssue['fields']['assignee']): JiraIssue {
  return {
    id: '1',
    key: 'PROJ-1',
    fields: {
      summary: 'Fix login bug',
      description: null,
      updated: null,
      project: null,
      status: null,
      assignee,
    },
  } as unknown as JiraIssue;
}

describe('toIssueData assignees', () => {
  it('uses displayName when present', () => {
    const data = toIssueData(
      makeIssue({ displayName: 'Alice', name: 'alice' } as JiraIssue['fields']['assignee']),
      'https://x.atlassian.net'
    );
    expect(data.assignees).toEqual(['Alice']);
  });

  it('falls back to assignee.name when displayName is missing, null, or blank', () => {
    for (const assignee of [
      { name: 'alice' },
      { displayName: null, name: 'alice' },
      { displayName: '', name: 'alice' },
      { displayName: '   ', name: 'alice' },
    ]) {
      const data = toIssueData(
        makeIssue(assignee as unknown as JiraIssue['fields']['assignee']),
        'https://x.atlassian.net'
      );
      expect(data.assignees).toEqual(['alice']);
    }
  });

  it('returns undefined instead of empty array when assignee has no usable name', () => {
    for (const assignee of [null, undefined, { displayName: '' }, { displayName: '   ' }]) {
      const data = toIssueData(
        makeIssue(assignee as unknown as JiraIssue['fields']['assignee']),
        'https://x.atlassian.net'
      );
      expect(data.assignees).toBeUndefined();
    }
  });
});

describe('toIssueData description', () => {
  const describeDoc = (...content: unknown[]) =>
    toIssueData(
      {
        key: 'PROJ-1',
        fields: { summary: 's', description: { type: 'doc', version: 1, content } },
      } as unknown as JiraIssue,
      'https://x.atlassian.net'
    ).description;
  const text = (value: string) => ({ type: 'text', text: value });
  const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });

  it('keeps line breaks inside a paragraph', () => {
    expect(describeDoc(paragraph(text('Steps:'), { type: 'hardBreak' }, text('Log in')))).toBe(
      'Steps:\nLog in'
    );
  });

  it('keeps mentions, statuses, emoji and pasted links', () => {
    expect(
      describeDoc(
        paragraph(
          { type: 'mention', attrs: { id: '1', text: '@Alice' } },
          text(' see '),
          { type: 'inlineCard', attrs: { url: 'https://example.com/spec' } },
          text(' '),
          { type: 'status', attrs: { text: 'BLOCKED', color: 'red' } },
          text(' '),
          { type: 'emoji', attrs: { shortName: ':warning:' } }
        )
      )
    ).toBe('@Alice see https://example.com/spec BLOCKED :warning:');
  });

  it('keeps an image caption with formatted text on one line', () => {
    const caption = { type: 'caption', content: [text('The '), text('login'), text(' page')] };
    expect(
      describeDoc({ type: 'mediaSingle', content: [{ type: 'media', attrs: {} }, caption] })
    ).toBe('\nThe login page');
  });

  it('puts a nested list, table cells and quoted paragraphs on their own lines', () => {
    const list = (...content: unknown[]) => ({
      type: 'bulletList',
      content: [{ type: 'listItem', content }],
    });
    const cell = (value: string) => ({ type: 'tableCell', content: [paragraph(text(value))] });
    expect(
      describeDoc(
        list(paragraph(text('Parent')), list(paragraph(text('Child')))),
        {
          type: 'table',
          content: [{ type: 'tableRow', content: [cell('Browser'), cell('Safari')] }],
        },
        { type: 'blockquote', content: [paragraph(text('First')), paragraph(text('Second'))] }
      )
    ).toBe('Parent\nChild\nBrowser\nSafari\nFirst\nSecond');
  });
});
