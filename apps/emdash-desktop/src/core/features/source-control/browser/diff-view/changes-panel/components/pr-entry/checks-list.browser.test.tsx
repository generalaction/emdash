import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PullRequestDetails } from '@core/services/pull-requests/api';
import { PrChecksList } from './checks-list';

vi.mock('@core/primitives/desktop-host/browser/host-client', () => ({ openExternal: vi.fn() }));
vi.mock('@core/primitives/external-links/browser', () => ({
  useMarkdownLinkOpener: () => vi.fn(),
}));

const pr: PullRequest = {
  url: 'https://github.com/example/repo/pull/7',
  provider: 'github',
  repositoryUrl: 'https://github.com/example/repo',
  baseRefName: 'main',
  baseRefOid: 'base',
  headRepositoryUrl: 'https://github.com/example/repo',
  headRefName: 'feature',
  headRefOid: 'head',
  identifier: '#7',
  title: 'Feature',
  description: null,
  status: 'open',
  isDraft: false,
  additions: null,
  deletions: null,
  changedFiles: null,
  commitCount: null,
  mergeableStatus: null,
  mergeStateStatus: null,
  reviewDecision: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  author: null,
  labels: [],
  assignees: [],
  checks: [],
};

const failed: PullRequestDetails = {
  pr: null,
  comments: [],
  commentsFetchedAt: null,
  refreshing: false,
  stale: true,
  errors: { metadata: { type: 'repository_not_registered', repositoryUrl: pr.repositoryUrl } },
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  root.unmount();
  host.remove();
});

it('shows load error when metadata failed before comments', async () => {
  root.render(<PrChecksList pr={pr} checks={[]} details={failed} />);
  await expect.poll(() => host.textContent).toContain('Unable to load comments');
  expect(host.textContent).not.toContain('No checks or comments');
});

it('keeps saying there are none when comments were read before the details failed', async () => {
  root.render(<PrChecksList pr={pr} checks={[]} details={{ ...failed, commentsFetchedAt: 1 }} />);
  await expect.poll(() => host.textContent).toContain('No checks or comments');
});

it('shows loading, not an error, while the details are read again', async () => {
  root.render(<PrChecksList pr={pr} checks={[]} details={{ ...failed, refreshing: true }} />);
  await expect.poll(() => host.textContent).toContain('Loading comments');
  expect(host.textContent).not.toContain('Unable to load');
});
