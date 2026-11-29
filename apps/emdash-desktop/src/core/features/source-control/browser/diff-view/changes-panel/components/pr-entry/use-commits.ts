import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import {
  checkoutSelector,
  getSourceControlClient,
} from '@core/features/source-control/api/browser/client';
import { commitRef } from '@core/primitives/git/api';
import { log } from '@core/primitives/logging/browser/logger';

const PAGE_SIZE = 50;

export type CommitRangeSource = 'pull-request' | 'branch';

export type CommitRange = {
  source: CommitRangeSource;
  baseRefOid: string;
  headRefOid: string;
};

export function shouldShowBranchCommits(
  range: CommitRange | undefined,
  count: number | undefined,
  isUnavailable: boolean
): boolean {
  return !!range && (isUnavailable || (count !== undefined && count > 0));
}

export function commitRangeForPullRequest(pr: PullRequest): CommitRange {
  return {
    source: 'pull-request',
    baseRefOid: pr.baseRefOid,
    headRefOid: pr.headRefOid,
  };
}

export const commitsQueryKey = (
  projectId: string,
  workspaceId: string,
  source: CommitRangeSource,
  baseRefOid: string,
  headRefOid: string
) => [projectId, workspaceId, 'commits', source, baseRefOid, headRefOid] as const;

export function useCommits(projectId: string, workspaceId: string, range: CommitRange | undefined) {
  const source = range?.source ?? 'branch';
  const baseRefOid = range?.baseRefOid ?? '';
  const headRefOid = range?.headRefOid ?? '';

  return useInfiniteQuery({
    queryKey: commitsQueryKey(projectId, workspaceId, source, baseRefOid, headRefOid),
    queryFn: async ({ pageParam }: { pageParam: number }) => {
      if (!range) return { commits: [], aheadCount: 0 };

      try {
        const client = await getSourceControlClient();
        const result = await client.checkout.getLog({
          ...checkoutSelector(workspaceId),
          options: {
            limit: PAGE_SIZE,
            skip: pageParam,
            base: commitRef(range.baseRefOid),
            head: commitRef(range.headRefOid),
          },
        });
        if (!result.success) throw new Error(result.error.message);
        return { commits: result.data.commits, aheadCount: result.data.totalCount };
      } catch (error) {
        log.error('Failed to load commits', {
          error,
          projectId,
          workspaceId,
          source: range.source,
          baseRefOid: range.baseRefOid,
          headRefOid: range.headRefOid,
          pageParam,
        });
        throw error;
      }
    },
    initialPageParam: 0,
    getNextPageParam: (lastPage, _all, lastPageParam) =>
      lastPage.commits.length === PAGE_SIZE ? lastPageParam + PAGE_SIZE : undefined,
    enabled: !!range,
    retry: false,
    retryOnMount: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
    staleTime: 5 * 60_000,
  });
}
