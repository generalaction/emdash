import type { GitBranchRef } from '@emdash/core/runtimes/git/api';
import { useCallback, useState } from 'react';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';

export type BranchSelectionState = ReturnType<typeof useBranchSelection>;

export type BranchSelectionInitial = {
  createBranchAndWorktree?: boolean;
  pushBranch?: boolean;
  branchOverride?: GitBranchRef;
};

export function useBranchSelection(
  selectedProjectId: string | undefined,
  defaultBranch: GitBranchRef | undefined,
  currentBranchName: string | null,
  isUnborn: boolean,
  /** Whether the project has a push remote; undefined while the remote list is still loading. */
  pushRemoteAvailable: boolean | undefined,
  initial?: BranchSelectionInitial,
  createBranchAndWorktreeByDefault = true
) {
  const { value: project } = useAppSettingsKey('project');
  const pushOnCreateByDefault = project?.pushOnCreate ?? true;

  // Like the push choice and the branch below, the choice between creating a
  // branch and checking one out belongs to the project it was made for: another
  // project starts from the default, as a new form for it would.
  const [createBranchAndWorktreeOverride, setCreateBranchAndWorktreeOverride] = useState<
    { projectId: string | undefined; value: boolean } | undefined
  >(
    initial?.createBranchAndWorktree !== undefined
      ? { projectId: selectedProjectId, value: initial.createBranchAndWorktree }
      : undefined
  );
  const createBranchAndWorktreeChoice =
    createBranchAndWorktreeOverride !== undefined &&
    createBranchAndWorktreeOverride.projectId === selectedProjectId
      ? createBranchAndWorktreeOverride.value
      : undefined;
  // The push choice is scoped to the project it was made for, like the branch
  // override below: switching projects drops it and the new project's default applies.
  const [pushBranchOverride, setPushBranchOverride] = useState<
    { projectId: string | undefined; value: boolean } | undefined
  >(
    initial?.pushBranch !== undefined
      ? { projectId: selectedProjectId, value: initial.pushBranch }
      : undefined
  );
  const pushBranchChoice =
    pushBranchOverride !== undefined && pushBranchOverride.projectId === selectedProjectId
      ? pushBranchOverride.value
      : undefined;
  const hasPushRemote = pushRemoteAvailable === true;
  // Derived rather than stored, so the default settles once the remote list loads.
  const pushBranch = pushBranchChoice ?? (pushRemoteAvailable !== false && pushOnCreateByDefault);
  const createBranchAndWorktreePreference =
    createBranchAndWorktreeChoice ?? createBranchAndWorktreeByDefault;
  const createBranchAndWorktree = isUnborn ? false : createBranchAndWorktreePreference;

  // Store the user's branch override alongside the project it belongs to.
  // When the project changes the override is for a different project and is
  // ignored, so defaultBranch takes effect automatically — no effect needed.
  const [branchOverride, setBranchOverride] = useState<
    { projectId: string; branch: GitBranchRef } | undefined
  >(
    initial?.branchOverride && selectedProjectId
      ? { projectId: selectedProjectId, branch: initial.branchOverride }
      : undefined
  );

  const fallbackBranch =
    !createBranchAndWorktree &&
    currentBranchName &&
    !(initial?.createBranchAndWorktree === false && initial.branchOverride === undefined)
      ? ({ type: 'local', branch: currentBranchName } satisfies GitBranchRef)
      : defaultBranch;

  const selectedBranch: GitBranchRef | undefined =
    branchOverride !== undefined && branchOverride.projectId === selectedProjectId
      ? branchOverride.branch
      : fallbackBranch;

  const setSelectedBranch = useCallback(
    (branch: GitBranchRef | undefined) => {
      if (!selectedProjectId || !branch) {
        setBranchOverride(undefined);
        return;
      }
      setBranchOverride({ projectId: selectedProjectId, branch });
    },
    [selectedProjectId]
  );
  const setPushBranch = useCallback(
    (value: boolean) => {
      setPushBranchOverride({ projectId: selectedProjectId, value });
    },
    [selectedProjectId]
  );
  const setCreateBranchAndWorktree = useCallback(
    (value: boolean) => {
      if (isUnborn) return;
      setCreateBranchAndWorktreeOverride({ projectId: selectedProjectId, value });
    },
    [isUnborn, selectedProjectId]
  );

  return {
    selectedBranch,
    setSelectedBranch,
    createBranchAndWorktree,
    setCreateBranchAndWorktree,
    pushBranch,
    setPushBranch,
    /** True when the user (or a stored automation) chose pushBranch for this project. */
    pushBranchChosen: pushBranchChoice !== undefined,
    hasPushRemote,
  };
}
