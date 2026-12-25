import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { getPrMergeLineActionText, PrMergeLine } from './pr-merge-line';

describe('getPrMergeLineActionText', () => {
  it('uses open PR wording while the PR can still be merged', () => {
    expect(getPrMergeLineActionText('open')).toBe('wants to merge');
  });

  it('uses merged wording after the PR is merged', () => {
    expect(getPrMergeLineActionText('merged')).toBe('merged');
  });

  it('distinguishes closed unmerged PRs from merged PRs', () => {
    expect(getPrMergeLineActionText('closed')).toBe('was closed without merging');
  });
});

describe('PrMergeLine', () => {
  it('shows the branch alone when neither the head repository nor the author is known', () => {
    const pr = {
      url: 'https://github.com/org/repo/pull/7',
      repositoryUrl: 'https://github.com/org/repo',
      headRepositoryUrl: '',
      headRefName: 'feature',
      baseRefName: 'main',
      status: 'open',
      author: null,
    } as PullRequest;
    const text = renderToStaticMarkup(createElement(PrMergeLine, { pr })).replace(/<[^>]*>/g, '|');
    expect(text).toContain('|feature|');
    expect(text).toContain('|org:main|');
  });
});
