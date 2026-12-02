import { useCallback, useMemo, useState } from 'react';
import { getProjectSettingsStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import { issueMentionToken } from '@core/primitives/issues/api';
import type { LinkedIssue } from '@core/primitives/linked-issues/api';
import { resolveBranchPrefix } from '@core/primitives/project-settings/api';
import { resolveTaskBranchName } from '@core/primitives/tasks/api';

export type BranchNameState = {
  branchName: string;
  setBranchName: (value: string) => void;
  isUserModified: boolean;
  branchAlreadyExists: boolean;
  /**
   * The generated name cannot be used yet: the project settings, which can
   * override the app branch prefix, are still loading.
   */
  branchPrefixPending: boolean;
};

export function useBranchName(opts: {
  taskName: string;
  linkedIssue?: LinkedIssue | null;
  projectId?: string;
  resetKey?: unknown;
  /** The caller never uses the generated name, so it need not wait for the project prefix. */
  unused?: boolean;
}): BranchNameState {
  const { taskName, linkedIssue, projectId, resetKey, unused = false } = opts;

  const { value: project } = useAppSettingsKey('project');
  const projectSettings = projectId ? getProjectSettingsStore(projectId) : undefined;
  const projectDurable = projectSettings?.durableDomains;
  const projectBranchPrefix = projectDurable?.gitIdentity.stored.branchPrefix;
  // Until the project settings load, a missing override cannot be told apart
  // from one that is not known yet. If the load fails, the app prefix applies.
  // A retry after a failed load keeps the old error until it ends, so a load in
  // flight counts as loading even when an error is set.
  const projectSettingsLoading =
    !unused &&
    !!projectSettings &&
    !projectDurable &&
    (projectSettings.pageData.loading || !projectSettings.pageData.error);
  const branchPrefix = resolveBranchPrefix({
    projectBranchPrefix,
    appBranchPrefix: project?.branchPrefix ?? '',
  }).value;
  const appendRandomSuffix = project?.appendRandomBranchSuffix ?? true;

  // Generate random suffix once per modal session.
  const suffix = useMemo(() => Math.random().toString(36).slice(2, 7), []);

  const derive = useCallback(
    (name: string) =>
      resolveTaskBranchName({
        rawBranch: name,
        branchPrefix,
        suffix,
        appendRandomSuffix,
        linkedIssue: linkedIssue ?? undefined,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [branchPrefix, appendRandomSuffix, suffix, linkedIssue]
  );

  const [userValue, setUserValue] = useState<string | undefined>(undefined);
  const [isUserModified, setIsUserModified] = useState(false);
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  const issueSource = linkedIssue
    ? issueMentionToken(linkedIssue.provider, linkedIssue.identifier, linkedIssue)
    : null;
  const [prevIssueSource, setPrevIssueSource] = useState(issueSource);

  // Reset when the project changes.
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    setPrevIssueSource(issueSource);
    setUserValue(undefined);
    setIsUserModified(false);
  }

  // When the linked issue changes (user selects a different issue), clear user override.
  if (issueSource !== prevIssueSource) {
    setPrevIssueSource(issueSource);
    setUserValue(undefined);
    setIsUserModified(false);
  }

  // While the project prefix is not known, show no generated name. Otherwise the
  // field shows the app prefix first and then changes to the project prefix.
  const branchName =
    userValue !== undefined ? userValue : projectSettingsLoading ? '' : derive(taskName);

  const setBranchName = useCallback((value: string) => {
    setUserValue(value);
    setIsUserModified(true);
  }, []);

  // Pre-flight: check against the already-loaded local branch list in the repository store.
  const repo = projectId ? getGitRepositoryStore(projectId) : undefined;
  const branchAlreadyExists =
    branchName.trim().length > 0 &&
    (repo?.localBranches.some((branch) => branch.ref === `refs/heads/${branchName}`) ?? false);

  const branchPrefixPending = !isUserModified && projectSettingsLoading;

  return { branchName, setBranchName, isUserModified, branchAlreadyExists, branchPrefixPending };
}
