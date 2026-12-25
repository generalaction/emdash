import type { GitBranchRef } from '@emdash/core/runtimes/git/api';
import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { useMemo, useState } from 'react';
import { getProjectSettingsStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import type { LinkedIssue } from '@core/primitives/linked-issues/api';
import { buildWorkspaceConfigFromPreset } from '@core/primitives/workspaces/api';
import { compileWorktreeGitPlan } from '@core/primitives/workspaces/api';
import { describeWorktreeGitPlan } from '@core/primitives/workspaces/api';
import type { WorkspaceConfig } from '@core/primitives/workspaces/api';
import type { WorkspacePresetId } from '@core/primitives/workspaces/api';
import type { WorktreeSetupStep } from '@core/primitives/workspaces/api';
import {
  useBranchName,
  type BranchNameState,
} from '../../../browser/create-task-modal/use-branch-name';
import {
  useBranchSelection,
  type BranchSelectionInitial,
  type BranchSelectionState,
} from '../../../browser/create-task-modal/use-branch-selection';
import { isSameBranch } from './branch-conflict';
import { type ProjectWorkspaceOption } from './project-workspace-options';
import { useProjectWorkspaceOptions } from './use-project-workspace-options';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Why submission is blocked while {@link WorkspaceConfigState.missingBranch} is
 * set. The default branch normally fills the picker in; when it can't be
 * resolved the picker sits behind the Workspace Settings tab, so point there.
 */
export const MISSING_BRANCH_REASON = 'Select a branch in Workspace Settings.';
export const MISSING_PUSH_REMOTE_REASON =
  'This project has no Git remote to push to. Add a remote, or turn off publishing in Workspace Settings.';
export const BRANCH_EXISTS_REASON = 'This branch already exists — choose another name.';
export const CHECKING_PUSH_REMOTE_REASON = 'Checking repository remotes…';

/** Top-level workspace creation mode — drives which detail panel is shown. */
export type WorkspaceMode = 'new-worktree' | 'existing';

export type WorkspaceConfigState = {
  // ── Mode & preset ──────────────────────────────────────────────────────
  mode: WorkspaceMode;
  setMode: (mode: WorkspaceMode) => void;
  /** The active preset within the current mode. Changing mode resets this. */
  presetId: WorkspacePresetId;
  setPresetId: (id: WorkspacePresetId) => void;

  // ── New-worktree detail ─────────────────────────────────────────────────
  branchSelection: BranchSelectionState;
  branchNameState: BranchNameState;

  // ── Existing-workspace detail ───────────────────────────────────────────
  selectedWorkspaceId: string | null;
  setSelectedWorkspaceId: (id: string | null) => void;
  workspaceOptions: ProjectWorkspaceOption[];
  workspaceOptionsLoading: boolean;

  // ── Derived ────────────────────────────────────────────────────────────
  /** The resolved WorkspaceConfig to pass to createTask. */
  resolvedConfig: WorkspaceConfig;
  /**
   * The provision-time step preview: a projection of the exact compiled worktree git
   * plan `createTask` executes, carrying real lifecycle step ids. Empty for
   * repository-instance targets, git-less configs, and incomplete input.
   */
  setupSteps: WorktreeSetupStep[];
  /** Whether enough information is present to submit the form. */
  isValid: boolean;
  /**
   * The new-worktree preset has no branch to start from: the repository's
   * default branch is unresolved (or still resolving) and the user has not
   * picked one. Surfaces use it to explain why submission is blocked.
   */
  missingBranch: boolean;
  /**
   * The preset creates a branch and the chosen name is an existing local branch.
   * `isValid` is false; surfaces show `BRANCH_EXISTS_REASON`.
   */
  branchNameTaken: boolean;
  /**
   * True when the branch is set to be pushed but the project has no push remote.
   * `isValid` is false; surfaces show `MISSING_PUSH_REMOTE_REASON`.
   */
  missingPushRemote: boolean;
  /** Pinned push remote name when that setting points at a deleted remote. */
  stalePushRemote: string | null;
  /** True while the project's remote list is still loading. */
  remotesLoading: boolean;
  /** True while submission must wait for remotes and publishing remains enabled. */
  pushRemotePending: boolean;
  /**
   * When the user picks "Checkout branch" in the new-worktree preset and the
   * chosen branch is already checked out in another worktree, this holds the
   * conflicting workspace so the UI can warn and offer a CTA.
   */
  branchConflict: ProjectWorkspaceOption | null;
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function defaultPresetForMode(mode: WorkspaceMode, hasPR: boolean): WorkspacePresetId {
  switch (mode) {
    case 'existing':
      return 'use-existing';
    case 'new-worktree':
      return hasPR ? 'checkout-pr' : 'new-worktree';
  }
}

function presetRequiresCommits(id: WorkspacePresetId): boolean {
  return id === 'new-worktree' || id === 'checkout-pr' || id === 'pr-new-branch';
}

function defaultMode(
  worktreesDisabled: boolean,
  initialMode: WorkspaceMode | undefined
): WorkspaceMode {
  if (worktreesDisabled) return 'existing';
  return initialMode ?? 'new-worktree';
}

function defaultPreset(opts: {
  mode: WorkspaceMode;
  hasPR: boolean;
  worktreesDisabled: boolean;
  initialPresetId?: WorkspacePresetId;
}): WorkspacePresetId {
  if (opts.worktreesDisabled) {
    if (opts.initialPresetId && !presetRequiresCommits(opts.initialPresetId)) {
      return opts.initialPresetId;
    }
    return 'repo-root';
  }
  return opts.initialPresetId ?? defaultPresetForMode(opts.mode, opts.hasPR);
}

/** Derives the WorkspaceMode that owns a given preset. */
export function modeForPreset(id: WorkspacePresetId): WorkspaceMode {
  switch (id) {
    case 'new-worktree':
    case 'checkout-pr':
    case 'pr-new-branch':
      return 'new-worktree';
    case 'repo-root':
    case 'use-existing':
      return 'existing';
  }
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export type WorkspaceConfigInitial = {
  mode?: WorkspaceMode;
  presetId?: WorkspacePresetId;
  selectedWorkspaceId?: string | null;
  branchSelection?: BranchSelectionInitial;
};

export function useWorkspaceConfig(opts: {
  projectId: string | undefined;
  defaultBranch: GitBranchRef | undefined;
  isUnborn: boolean;
  hasRepository?: boolean;
  currentBranch: string | null;
  repositoryWorkspaceId: string | null | undefined;
  pr: PullRequest | null;
  taskName: string;
  linkedIssue: LinkedIssue | null;
  createBranchAndWorktreeDefault?: boolean;
  /**
   * The caller does not use the generated branch name (automations name the
   * branch when they run), so a project prefix that is still loading does not
   * block it.
   */
  branchNameUnused?: boolean;
  /**
   * A branch the caller already stores a checkout of (an automation saved with it).
   * A worktree for it is reported in `branchConflict` but does not make the form
   * invalid: refusing it would only block saving the caller's other fields.
   */
  storedCheckoutBranch?: string;
  resetKey?: unknown;
  initial?: WorkspaceConfigInitial;
}): WorkspaceConfigState {
  const {
    projectId,
    defaultBranch,
    isUnborn,
    hasRepository = true,
    currentBranch,
    repositoryWorkspaceId,
    pr,
    taskName,
    linkedIssue,
    createBranchAndWorktreeDefault = true,
    branchNameUnused = false,
    storedCheckoutBranch,
    resetKey,
    initial,
  } = opts;

  const hasPR = !!pr;
  const worktreesDisabled = isUnborn || !hasRepository;
  const initialMode = defaultMode(worktreesDisabled, initial?.mode);
  const [mode, setModeRaw] = useState<WorkspaceMode>(initialMode);
  const [presetId, setPresetIdRaw] = useState<WorkspacePresetId>(() =>
    defaultPreset({
      mode: initialMode,
      hasPR,
      worktreesDisabled,
      initialPresetId: initial?.presetId,
    })
  );
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(
    initial?.selectedWorkspaceId ?? null
  );

  // Reset when the project changes.
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (resetKey !== prevResetKey) {
    setPrevResetKey(resetKey);
    const nextMode = defaultMode(worktreesDisabled, undefined);
    setModeRaw(nextMode);
    setPresetIdRaw(defaultPreset({ mode: nextMode, hasPR, worktreesDisabled }));
    setSelectedWorkspaceId(null);
  }

  const [prevWorktreesDisabled, setPrevWorktreesDisabled] = useState(worktreesDisabled);
  if (worktreesDisabled !== prevWorktreesDisabled) {
    setPrevWorktreesDisabled(worktreesDisabled);
    if (worktreesDisabled && presetRequiresCommits(presetId)) {
      setModeRaw('existing');
      setPresetIdRaw('repo-root');
      setSelectedWorkspaceId(null);
    }
  }

  // When a PR becomes available or is removed, always update the preset.
  const [prevHasPR, setPrevHasPR] = useState(hasPR);
  if (hasPR !== prevHasPR) {
    setPrevHasPR(hasPR);
    if (hasPR) {
      if (!worktreesDisabled) {
        setModeRaw('new-worktree');
        setPresetIdRaw('checkout-pr');
      }
    } else if (presetId === 'checkout-pr' || presetId === 'pr-new-branch') {
      const nextMode = defaultMode(worktreesDisabled, undefined);
      setModeRaw(nextMode);
      setPresetIdRaw(defaultPreset({ mode: nextMode, hasPR: false, worktreesDisabled }));
    }
  }

  const setMode = (next: WorkspaceMode) => {
    const normalizedMode = worktreesDisabled && next === 'new-worktree' ? 'existing' : next;
    setModeRaw(normalizedMode);
    setPresetIdRaw(defaultPreset({ mode: normalizedMode, hasPR, worktreesDisabled }));
    if (normalizedMode !== 'existing') setSelectedWorkspaceId(null);
  };

  const setPresetId = (id: WorkspacePresetId) => {
    const normalizedId = worktreesDisabled && presetRequiresCommits(id) ? 'repo-root' : id;
    setPresetIdRaw(normalizedId);
    setModeRaw(modeForPreset(normalizedId));
    // Clear selected workspace when leaving 'existing' presets.
    if (modeForPreset(normalizedId) !== 'existing') setSelectedWorkspaceId(null);
  };

  // ── Inner hooks ──────────────────────────────────────────────────────────

  const repo = projectId ? getGitRepositoryStore(projectId) : undefined;
  const baseRemote = repo?.baseRemote?.name ?? null;
  const pushRemote = repo?.pushRemote?.name ?? null;
  // Until the remote list has loaded, "no push remote" is not yet known.
  const remotesKnown = repo !== undefined && repo.remotesObservation.kind !== 'unavailable';
  const pushRemoteProvenance = repo?.effectiveGitSettings?.pushRemote.provenance;
  const stalePushRemote =
    remotesKnown && pushRemoteProvenance?.kind === 'broken-setting'
      ? pushRemoteProvenance.staleValue
      : null;
  const branchSelection = useBranchSelection(
    projectId,
    defaultBranch,
    currentBranch,
    isUnborn,
    // A stale pin counts as available for the push default and switch
    // visibility, so the missing-remote block below surfaces by name instead
    // of silently creating the task unpublished; turning the switch off
    // then explicitly unblocks creation.
    remotesKnown ? pushRemote !== null || stalePushRemote !== null : projectId ? undefined : false,
    initial?.branchSelection,
    createBranchAndWorktreeDefault
  );

  const branchNameState = useBranchName({
    taskName,
    linkedIssue,
    projectId,
    resetKey,
    unused: branchNameUnused,
  });

  const branchPrefixPending = !branchNameUnused && branchNameState.branchPrefixPending;

  // ── Resolved config ──────────────────────────────────────────────────────

  const resolvedConfig = useMemo((): WorkspaceConfig => {
    try {
      return buildWorkspaceConfigFromPreset(
        presetId,
        {
          defaultBranch,
          currentBranch: currentBranch ?? undefined,
          pr: pr ?? undefined,
          repositoryWorkspaceId: repositoryWorkspaceId ?? undefined,
          existingWorkspaceId: selectedWorkspaceId ?? undefined,
        },
        {
          branchName: branchNameState.branchName,
          fromBranch: branchSelection.selectedBranch,
          pushBranch: branchSelection.pushBranch,
          createBranch: branchSelection.createBranchAndWorktree,
          taskBranch: branchNameState.branchName,
        }
      );
    } catch {
      // Return a safe fallback when context is incomplete (e.g. PR not yet selected).
      return {
        version: '2',
        git: { kind: 'none' },
        workspace: repositoryWorkspaceId
          ? { kind: 'repository-instance', workspaceId: repositoryWorkspaceId }
          : { kind: 'new-worktree' },
      };
    }
  }, [
    presetId,
    defaultBranch,
    currentBranch,
    pr,
    repositoryWorkspaceId,
    selectedWorkspaceId,
    branchSelection.createBranchAndWorktree,
    branchNameState.branchName,
    branchSelection.selectedBranch,
    branchSelection.pushBranch,
  ]);

  // ── Setup steps ───────────────────────────────────────────────────────────

  // Same registry resolution as execution; the input remains the raw personal layer in settings.
  const preservePatterns = projectId
    ? getProjectSettingsStore(projectId)?.domains?.fileHandling.resolved.preservePatterns.value
    : undefined;
  const setupSteps = useMemo((): WorktreeSetupStep[] => {
    // One compiler for preview and execution: the same `compileWorktreeGitPlan` call
    // `createTask` makes, so the preview describes exactly the bytes sent to the verb.
    // Incomplete state is gated here: `resolvedConfig` already falls back to
    // `git: 'none'` when the preset context is incomplete (e.g. no PR selected), and
    // an empty branch name hides the preview instead of promising a nameless branch.
    const git = resolvedConfig.git;
    if (resolvedConfig.workspace.kind === 'repository-instance' || git.kind === 'none') return [];
    let plan;
    try {
      plan = compileWorktreeGitPlan(git, { baseRemote, pushRemote });
    } catch {
      // PR-sourced plans need a base remote and publication needs a push remote;
      // node-side createTask refuses the same cases, so the preview shows no
      // steps instead of a plan that execution would reject.
      return [];
    }
    if (plan.branch.trim() === '') return [];
    return describeWorktreeGitPlan(plan, { preservePatterns: preservePatterns ?? [] });
  }, [resolvedConfig, baseRemote, pushRemote, preservePatterns]);

  // ── Branch conflict ───────────────────────────────────────────────────────

  const { data: workspaceOptions, isLoading: workspaceOptionsLoading } =
    useProjectWorkspaceOptions(projectId);

  const remotes = repo?.remotes;
  const branchConflict = useMemo((): ProjectWorkspaceOption | null => {
    if (presetId !== 'new-worktree' || branchSelection.createBranchAndWorktree) return null;
    const selectedName = branchSelection.selectedBranch?.branch;
    if (!selectedName) return null;
    const remoteNames = remotes?.map((remote) => remote.name) ?? [];

    return (
      workspaceOptions.find((ws) => {
        if (ws.kind === 'repository' || ws.disabledReason) return false;
        return !!ws.branchName && isSameBranch(ws.branchName, selectedName, remoteNames);
      }) ?? null
    );
  }, [
    presetId,
    branchSelection.createBranchAndWorktree,
    branchSelection.selectedBranch,
    workspaceOptions,
    remotes,
  ]);

  // ── Validity ─────────────────────────────────────────────────────────────

  const missingBranch = presetId === 'new-worktree' && branchSelection.selectedBranch === undefined;
  const git = resolvedConfig.git;
  const canPublish =
    git.kind === 'create-branch' || (git.kind === 'pr-branch' && git.taskBranch !== undefined);
  const missingPushRemote =
    canPublish && remotesKnown && pushRemote === null && git.pushBranch === true;
  const remotesLoading = !!projectId && !remotesKnown;
  // While remotes load, the push default is unsettled; wait unless the user turned publishing off.
  const createsBranch =
    presetId === 'pr-new-branch' ||
    (presetId === 'new-worktree' && branchSelection.createBranchAndWorktree);
  const pushRemotePending = remotesLoading && createsBranch && branchSelection.pushBranch;
  const branchNameTaken = createsBranch && branchNameState.branchAlreadyExists;

  const presetValid = useMemo((): boolean => {
    if (mode === 'existing') {
      if (presetId === 'repo-root') return !!repositoryWorkspaceId;
      return workspaceOptions.some(
        (workspace) => workspace.workspaceId === selectedWorkspaceId && !workspace.disabledReason
      );
    }

    // new-worktree
    if (presetId === 'checkout-pr' || presetId === 'pr-new-branch') {
      if (!pr) return false;
      if (presetId === 'pr-new-branch') {
        return (
          branchNameState.branchName.trim().length > 0 &&
          !branchNameState.branchAlreadyExists &&
          !branchPrefixPending
        );
      }
      return true;
    }

    // new-worktree — checkout existing branch
    if (!branchSelection.createBranchAndWorktree) {
      return (
        branchSelection.selectedBranch !== undefined &&
        (!branchConflict || branchSelection.selectedBranch.branch === storedCheckoutBranch)
      );
    }

    // new-worktree — create new branch
    return (
      branchNameState.branchName.trim().length > 0 &&
      !branchNameState.branchAlreadyExists &&
      !branchPrefixPending &&
      branchSelection.selectedBranch !== undefined
    );
  }, [
    mode,
    presetId,
    pr,
    selectedWorkspaceId,
    repositoryWorkspaceId,
    workspaceOptions,
    branchNameState.branchName,
    branchNameState.branchAlreadyExists,
    branchPrefixPending,
    branchSelection.selectedBranch,
    branchSelection.createBranchAndWorktree,
    branchConflict,
    storedCheckoutBranch,
  ]);
  const isValid = presetValid && !missingPushRemote && !pushRemotePending;

  return {
    mode,
    setMode,
    presetId,
    setPresetId,
    branchSelection,
    branchNameState,
    selectedWorkspaceId,
    setSelectedWorkspaceId,
    workspaceOptions,
    workspaceOptionsLoading,
    resolvedConfig,
    setupSteps,
    isValid,
    missingBranch,
    branchNameTaken,
    missingPushRemote,
    stalePushRemote,
    remotesLoading,
    pushRemotePending,
    branchConflict,
  };
}
