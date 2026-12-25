import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceObservedPrFacts } from '@core/primitives/tasks/api';
import { derivePrAssociation, type PrCacheLookups } from './derive-pr-association';

const repositoryUrl = 'https://github.com/emdash/emdash';

function observedFixture(
  overrides: Partial<WorkspaceObservedPrFacts> = {}
): WorkspaceObservedPrFacts {
  return {
    branch: null,
    prBreadcrumb: null,
    upstream: null,
    headOid: null,
    ahead: null,
    behind: null,
    ...overrides,
  };
}

function pullRequestFixture(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    url: `${repositoryUrl}/pull/1`,
    provider: 'github',
    repositoryUrl,
    baseRefName: 'main',
    baseRefOid: 'base',
    headRepositoryUrl: repositoryUrl,
    headRefName: 'feature',
    headRefOid: 'head',
    identifier: '#1',
    title: 'Feature',
    description: null,
    status: 'open',
    isDraft: false,
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    commitCount: 1,
    mergeableStatus: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    author: null,
    labels: [],
    assignees: [],
    checks: [],
    ...overrides,
  };
}

function cacheOf(prs: PullRequest[]): PrCacheLookups {
  return {
    byUrl: vi.fn(async (url: string) => prs.find((pr) => pr.url === url) ?? null),
    byHead: vi.fn(async (head) =>
      prs.filter(
        (pr) => pr.headRepositoryUrl === head.repositoryUrl && pr.headRefName === head.refName
      )
    ),
  };
}

describe('derivePrAssociation', () => {
  it('associates through a validated breadcrumb even when the branch differs (pr-new-branch)', async () => {
    const pr = pullRequestFixture({ url: `${repositoryUrl}/pull/42`, headRefName: 'their-branch' });
    const lookups = cacheOf([pr]);

    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'my-task-branch',
        prBreadcrumb: `${repositoryUrl}/pull/42`,
      }),
      checkoutBranch: 'my-task-branch',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([pr]);
    expect(lookups.byHead).not.toHaveBeenCalled();
  });

  it('never lets head matching override a validated breadcrumb', async () => {
    const breadcrumbPr = pullRequestFixture({
      url: `${repositoryUrl}/pull/42`,
      headRefName: 'their-branch',
    });
    const branchPr = pullRequestFixture({
      url: `${repositoryUrl}/pull/43`,
      headRefName: 'shared-branch',
    });
    const lookups = cacheOf([breadcrumbPr, branchPr]);

    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'shared-branch',
        prBreadcrumb: breadcrumbPr.url,
      }),
      checkoutBranch: 'shared-branch',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([breadcrumbPr]);
    expect(lookups.byHead).not.toHaveBeenCalled();
  });

  it('silently ignores a breadcrumb the cache cannot validate and falls back to head matching', async () => {
    const pr = pullRequestFixture({ headRefName: 'feature' });
    const lookups = cacheOf([pr]);

    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'feature',
        prBreadcrumb: `${repositoryUrl}/pull/9999`,
      }),
      checkoutBranch: 'feature',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([pr]);
  });

  it('recognizes gh pr checkout worktrees through the upstream convention', async () => {
    const pr = pullRequestFixture({ url: `${repositoryUrl}/pull/7`, headRefName: 'contrib' });
    const lookups = cacheOf([pr]);

    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'contrib',
        upstream: {
          mergeRef: 'refs/pull/7/head',
          remoteUrl: 'git@github.com:emdash/emdash.git',
        },
      }),
      checkoutBranch: 'contrib',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([pr]);
    expect(lookups.byHead).not.toHaveBeenCalled();
  });

  it('does not treat ordinary branch upstreams as PR conventions', async () => {
    const pr = pullRequestFixture({ headRefName: 'feature' });
    const lookups = cacheOf([pr]);

    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'feature',
        upstream: {
          mergeRef: 'refs/heads/feature',
          remoteUrl: 'https://github.com/emdash/emdash',
        },
      }),
      checkoutBranch: 'feature',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([pr]);
    expect(lookups.byUrl).not.toHaveBeenCalled();
  });

  it('does not associate the same branch name from another head repository', async () => {
    const forkPr = pullRequestFixture({
      headRepositoryUrl: 'https://github.com/contributor/emdash',
      headRefName: 'main',
    });
    const lookups = cacheOf([forkPr]);

    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'main',
        upstream: {
          mergeRef: 'refs/heads/main',
          remoteUrl: repositoryUrl,
        },
      }),
      checkoutBranch: 'main',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([]);
  });

  it('matches a fork PR through its exact upstream repository and remote branch', async () => {
    const forkRepositoryUrl = 'https://github.com/contributor/emdash';
    const forkPr = pullRequestFixture({
      headRepositoryUrl: forkRepositoryUrl,
      headRefName: 'published-feature',
    });
    const lookups = cacheOf([forkPr]);

    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'local-feature',
        upstream: {
          mergeRef: 'refs/heads/published-feature',
          remoteUrl: 'git@github.com:contributor/emdash.git',
        },
      }),
      checkoutBranch: 'local-feature',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([forkPr]);
    expect(lookups.byHead).toHaveBeenCalledWith({
      repositoryUrl: forkRepositoryUrl,
      refName: 'published-feature',
    });
  });

  it('falls all the way through when neither breadcrumb nor convention validates', async () => {
    const lookups = cacheOf([]);

    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'feature',
        prBreadcrumb: `${repositoryUrl}/pull/1`,
        upstream: {
          mergeRef: 'refs/pull/2/head',
          remoteUrl: 'https://github.com/emdash/emdash',
        },
      }),
      checkoutBranch: 'feature',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([]);
    expect(lookups.byUrl).toHaveBeenCalledWith(`${repositoryUrl}/pull/1`);
    expect(lookups.byUrl).toHaveBeenCalledWith(`${repositoryUrl}/pull/2`);
    expect(lookups.byHead).toHaveBeenCalledWith({
      repositoryUrl,
      refName: 'feature',
    });
  });

  it('does not re-validate a recognized URL identical to the failed breadcrumb', async () => {
    const lookups = cacheOf([]);

    await derivePrAssociation({
      observed: observedFixture({
        branch: 'feature',
        prBreadcrumb: `${repositoryUrl}/pull/5`,
        upstream: {
          mergeRef: 'refs/pull/5/head',
          remoteUrl: 'https://github.com/emdash/emdash',
        },
      }),
      checkoutBranch: 'feature',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(lookups.byUrl).toHaveBeenCalledTimes(1);
  });

  it('degrades to push-remote head matching on old hosts with no observation', async () => {
    const pr = pullRequestFixture({ headRefName: 'feature' });
    const lookups = cacheOf([pr]);

    const prs = await derivePrAssociation({
      observed: null,
      checkoutBranch: 'feature',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([pr]);
    expect(lookups.byUrl).not.toHaveBeenCalled();
  });

  it('uses the observed branch for fallback when the checkout store has none yet', async () => {
    const pr = pullRequestFixture({ headRefName: 'observed-branch' });
    const lookups = cacheOf([pr]);

    const prs = await derivePrAssociation({
      observed: observedFixture({ branch: 'observed-branch' }),
      checkoutBranch: null,
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([pr]);
  });

  it('returns no association when no branch is known anywhere', async () => {
    const lookups = cacheOf([pullRequestFixture()]);

    const prs = await derivePrAssociation({
      observed: null,
      checkoutBranch: null,
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups,
    });

    expect(prs).toEqual([]);
    expect(lookups.byHead).not.toHaveBeenCalled();
  });

  it('looks a breadcrumb up as recorded, since its owner and port can differ from the key', async () => {
    const prBreadcrumb = 'https://ghe.test:8443/New-Org/New-Repo/pull/42';
    const pr = pullRequestFixture({ headRefName: 'their-branch', webUrl: prBreadcrumb });
    const byUrl = vi.fn(async (url: string) => (url === pr.webUrl ? pr : null));
    const prs = await derivePrAssociation({
      observed: observedFixture({ branch: 'my-task-branch', prBreadcrumb }),
      checkoutBranch: 'my-task-branch',
      fallbackHeadRepositoryUrl: repositoryUrl,
      lookups: { byUrl, byHead: async () => [] },
    });
    expect(prs).toEqual([pr]);
    expect(byUrl).toHaveBeenCalledWith(prBreadcrumb);
  });

  it.each([
    ['base', 'https://github.com/Emdash/Emdash.GIT', repositoryUrl],
    ['fork', 'git@github.com:ForkUser/Emdash.git', 'https://github.com/forkuser/emdash'],
  ])('looks a mixed-case %s upstream up by its folded key', async (_kind, remoteUrl, head) => {
    const pr = pullRequestFixture({ headRepositoryUrl: head });
    const prs = await derivePrAssociation({
      observed: observedFixture({
        branch: 'feature',
        upstream: { mergeRef: 'refs/heads/feature', remoteUrl },
      }),
      checkoutBranch: 'feature',
      fallbackHeadRepositoryUrl: null,
      lookups: cacheOf([pr]),
    });
    expect(prs).toEqual([pr]);
  });
});
