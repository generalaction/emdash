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
