import { beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshLinkedIssueContext } from '@core/features/tasks/browser/issue-context/refresh-linked-issue-context';
import type { LinkedIssue } from '@core/primitives/linked-issues/api';

const mocks = vi.hoisted(() => ({
  getIssueContext: vi.fn(),
}));

vi.mock('@core/features/issues/api/browser/client', () => ({
  getIssuesClient: async () => ({
    getIssueContext: mocks.getIssueContext,
  }),
}));

function makeIssue(overrides: Partial<LinkedIssue> = {}): LinkedIssue {
  return {
    provider: 'linear',
    identifier: 'ENG-1201',
    title: 'Paste full issue history and comments',
    url: 'https://linear.app/general-action/issue/ENG-1201',
    ...overrides,
  };
}

describe('refreshLinkedIssueContext', () => {
  beforeEach(() => {
    mocks.getIssueContext.mockReset();
  });

  it('returns the issue without fetching when no project id is given', async () => {
    const issue = makeIssue();

    await expect(refreshLinkedIssueContext(issue, undefined)).resolves.toBe(issue);
    expect(mocks.getIssueContext).not.toHaveBeenCalled();
  });

  it('falls back to the original issue when refresh fails', async () => {
    const issue = makeIssue();
    mocks.getIssueContext.mockResolvedValue({
      success: false,
      error: { type: 'not_found_or_no_access', message: 'not found' },
    });

    await expect(refreshLinkedIssueContext(issue, 'project-1')).resolves.toBe(issue);
  });
});
