import type { LinkedIssue } from '@core/primitives/linked-issues/api';

type ResolveTaskBranchNameInput = {
  rawBranch: string;
  branchPrefix: string;
  suffix: string;
  appendRandomSuffix: boolean;
  linkedIssue?: LinkedIssue;
};

export function resolveTaskBranchName({
  rawBranch,
  branchPrefix,
  suffix,
  appendRandomSuffix,
  linkedIssue,
}: ResolveTaskBranchNameInput): string {
  const linearBranchName =
    linkedIssue?.provider === 'linear' ? linkedIssue.branchName?.trim() : undefined;

  if (linearBranchName) {
    return linearBranchName;
  }

  const shouldAppendSuffix = appendRandomSuffix && linkedIssue?.provider !== 'linear';
  const branch = shouldAppendSuffix ? `${rawBranch}-${suffix}` : rawBranch;
  return branchPrefix ? `${branchPrefix}/${branch}` : branch;
}
