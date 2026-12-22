import { describe, expect, it } from 'vitest';
import { toIssueData } from './mapper';
import type { YouTrackIssueSummaryNode } from './queries';

function makeIssue(overrides: Partial<YouTrackIssueSummaryNode> = {}): YouTrackIssueSummaryNode {
  return {
    idReadable: 'PROJ-42',
    summary: 'Fix auth timeout',
    description: 'Details',
    updated: 1_700_000_000_000,
    project: { name: 'Core' },
    customFields: [],
    ...overrides,
  };
}

describe('youtrack toIssueData', () => {
  it('handles null and omitted values on MultiUserIssueCustomField and SingleUserIssueCustomField', () => {
    const nullMulti = makeIssue({
      customFields: [{ $type: 'MultiUserIssueCustomField', name: 'Assignee', value: null }],
    });
    expect(toIssueData(nullMulti, 'https://team.youtrack.cloud').assignees).toBeUndefined();

    const omittedMulti = makeIssue({
      customFields: [{ $type: 'MultiUserIssueCustomField', name: 'Assignee', value: undefined }],
    });
    expect(toIssueData(omittedMulti, 'https://team.youtrack.cloud').assignees).toBeUndefined();

    const omittedSingle = makeIssue({
      customFields: [
        { $type: 'SingleUserIssueCustomField', name: 'Assignee', value: undefined },
        { $type: 'StateIssueCustomField', name: 'State', value: undefined },
      ],
    });
    const mapped = toIssueData(omittedSingle, 'https://team.youtrack.cloud');
    expect(mapped.assignees).toBeUndefined();
    expect(mapped.status).toBeUndefined();
  });

  it('trims whitespace-only user names before falling back to name or login', () => {
    const issue = makeIssue({
      customFields: [
        {
          $type: 'MultiUserIssueCustomField',
          name: 'Assignee',
          value: [
            { fullName: '   ', name: '  Alice  ', login: 'alice' },
            { fullName: '', name: '   ', login: 'bob' },
            { fullName: '   ', name: '', login: '  ' },
          ],
        },
      ],
    });

    expect(toIssueData(issue, 'https://team.youtrack.cloud').assignees).toEqual(['Alice', 'bob']);
  });

  it('strips trailing slashes from instanceUrl when building issue URL', () => {
    const issue = makeIssue({ idReadable: 'PROJ-7' });
    expect(toIssueData(issue, 'https://team.youtrack.cloud///').url).toBe(
      'https://team.youtrack.cloud/issue/PROJ-7'
    );
  });
});
