import type { PullRequest, PullRequestCheck } from '@emdash/plugins/pull-requests/schemas';
import { computeCheckRunsSummary } from '@core/features/github/api/browser/checks/utils';

export type MergeSeverity = 'success' | 'warning' | 'error' | 'neutral';
export type MergeCheckState = 'pending' | 'failed' | 'passing' | 'unknown';

export type MergeUiState = {
  kind: 'ready' | 'draft' | 'conflicts' | 'behind' | 'blocked' | 'unstable' | 'unknown';
  severity: MergeSeverity;
  title: string;
  canMerge: boolean;
  canBypassRequirements: boolean;
};

export function deriveMergeCheckState(checks: PullRequestCheck[]): MergeCheckState {
  const summary = computeCheckRunsSummary(checks);
  if (summary.failed > 0) return 'failed';
  if (summary.pending > 0) return 'pending';
  if (summary.passed > 0) return 'passing';
  return 'unknown';
}

export function computeMergeUiState(pr: PullRequest): MergeUiState {
  const short = pr.provider === 'gitlab' ? 'MR' : 'PR';
  const canBypass = pr.provider !== 'gitlab';
  if (pr.status !== 'open') {
    return {
      kind: 'unknown',
      severity: 'neutral',
      title: 'Merge status unknown',
      canMerge: false,
      canBypassRequirements: false,
    };
  }
  if (pr.isDraft) {
    return {
      kind: 'draft',
      severity: 'neutral',
      title: pr.provider === 'gitlab' ? 'Draft merge request' : 'Draft pull request',
      canMerge: false,
      canBypassRequirements: false,
    };
  }
  switch (pr.mergeStateStatus) {
    case 'CLEAN':
      return {
        kind: 'ready',
        severity: 'success',
        title: 'Ready to merge',
        canMerge: true,
        canBypassRequirements: false,
      };
    case 'DIRTY':
      return {
        kind: 'conflicts',
        severity: 'error',
        title: 'Merge conflicts',
        canMerge: false,
        canBypassRequirements: false,
      };
    case 'BEHIND':
      return {
        kind: 'behind',
        severity: 'warning',
        title: 'Branch is out-of-date',
        canMerge: false,
        canBypassRequirements: canBypass,
      };
    case 'BLOCKED':
      return {
        kind: 'blocked',
        severity: 'error',
        title: 'Merging is blocked',
        canMerge: false,
        canBypassRequirements: canBypass,
      };
    case 'HAS_HOOKS':
      return {
        kind: 'blocked',
        severity: 'error',
        title: 'Merging is blocked',
        canMerge: false,
        canBypassRequirements: canBypass,
      };
    case 'UNSTABLE':
      switch (
        pr.checkSummary === undefined
          ? deriveMergeCheckState(pr.checks)
          : pr.checkSummary === 'SUCCESS'
            ? 'passing'
            : pr.checkSummary === 'FAILURE' || pr.checkSummary === 'ERROR'
              ? 'failed'
              : pr.checkSummary === 'PENDING' || pr.checkSummary === 'EXPECTED'
                ? 'pending'
                : 'unknown'
      ) {
        case 'pending':
          return {
            kind: 'unstable',
            severity: 'warning',
            title: 'Checks still running',
            canMerge: false,
            canBypassRequirements: canBypass,
          };
        case 'failed':
          return {
            kind: 'unstable',
            severity: 'warning',
            title: 'Checks not passing',
            canMerge: false,
            canBypassRequirements: canBypass,
          };
        case 'passing':
          return {
            kind: 'unstable',
            severity: 'warning',
            title: `Checks passing, but ${short} is unstable`,
            canMerge: false,
            canBypassRequirements: canBypass,
          };
        case 'unknown':
          return {
            kind: 'unstable',
            severity: 'warning',
            title: 'Checks pending or not passing',
            canMerge: false,
            canBypassRequirements: canBypass,
          };
      }
    default:
      return {
        kind: 'unknown',
        severity: 'neutral',
        title: 'Merge status unknown',
        canMerge: false,
        canBypassRequirements: false,
      };
  }
}
