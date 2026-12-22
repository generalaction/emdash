import { Input, SplitButton, Textarea, toast } from '@emdash/ui/react/primitives';
import { card } from '@emdash/ui/styles/recipes/card';
import { CheckCircle, Loader2 } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import { getTaskGitCheckoutStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import { formatPushErrorDetail } from '@core/features/source-control/api/git-error-messages';
import { gitCheckoutStoreToken } from '@core/features/source-control/contributions/browser/workspace-store-tokens';
import { formatErrorType } from '@core/features/tasks/api/browser/utils';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import {
  useTaskComposition,
  useWorkspace,
  useWorkspaceId,
} from '@core/features/workbench/api/browser/task-composition-context';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { cn } from '@core/primitives/styling/browser/cn';

interface CommitCardProps {
  autoStage?: boolean;
}

export const CommitCard = observer(function CommitCard({ autoStage = false }: CommitCardProps) {
  const { projectId, taskId } = useTaskViewContext();
  const workspaceId = useWorkspaceId();
  const taskView = useTaskComposition();
  const workspace = useWorkspace();
  const git = workspace.get(gitCheckoutStoreToken);
  const diffView = taskView.diffView;
  const changesView = diffView?.changesView ?? null;
  const hasPRs = changesView?.expandedSections.pullRequests ?? false;

  const openCreatePrModal = useOpenModal('createPrModal');
  const repository = getGitRepositoryStore(projectId);
  const repositoryUrl = repository?.pullRequestRepositoryUrl ?? null;

  if (!diffView || !changesView) return null;

  const draft = changesView.commitDraft;
  const { title: commitMessage, description, phase } = draft;
  const fullMessage = description ? `${commitMessage}\n\n${description}` : commitMessage;
  const isInFlight = phase !== 'idle';

  const branchName = getTaskGitCheckoutStore(projectId, taskId)?.branchName;
  const hasOpenPr = taskView.prStore?.pullRequests.some((p) => p.status === 'open') ?? false;
  const canCreatePr =
    repository?.providerRepository?.capabilities.pullRequests &&
    Boolean(repositoryUrl) &&
    Boolean(branchName) &&
    !hasOpenPr;

  const stageAllIfNeeded = async (): Promise<boolean> => {
    if (!autoStage) return true;
    changesView.suppressNextAutoExpand('staged');
    const result = await git.stageAllFiles();
    if (!result.success) {
      toast.error(`Failed to stage changes: ${formatErrorType(result.error)} `);
      draft.setPhase('idle');
      return false;
    }
    return true;
  };

  const doCommit = async () => {
    draft.setPhase('committing');
    if (!(await stageAllIfNeeded())) return;
    const result = await git.commit(fullMessage);
    if (!result.success) {
      toast.error(`Failed to commit changes: ${formatErrorType(result.error)} `);
      draft.setPhase('idle');
      return;
    }
    draft.clear();
    if (!autoStage) {
      changesView.setExpanded({ unstaged: true, staged: false, pullRequests: hasPRs });
    }
    draft.setPhase('commit-only-done');
    setTimeout(() => draft.setPhase('idle'), 3000);
  };

  const doCommitAndPush = async () => {
    draft.setPhase('committing');
    if (!(await stageAllIfNeeded())) return;
    const commitResult = await git.commit(fullMessage);
    if (!commitResult.success) {
      toast.error(`Failed to commit changes: ${formatErrorType(commitResult.error)} `);
      draft.setPhase('idle');
      return;
    }
    draft.clear();
    if (!autoStage) {
      changesView.setExpanded({ unstaged: true, staged: false, pullRequests: hasPRs });
    }
    draft.setPhase('committed');
    await new Promise((r) => setTimeout(r, 1000));
    draft.setPhase('pushing');
    let pushResult;
    try {
      pushResult = git.isPublished ? await git.push() : await git.publishCurrentBranch();
    } catch (error) {
      // The commit already landed, so report this as a failed push, not a failed commit.
      toast.error(`Failed to push: ${errorMessage(error)}`);
      draft.setPhase('idle');
      return;
    }
    if (!pushResult.success) {
      toast.error(`Failed to push: ${formatPushErrorDetail(pushResult.error)}`);
      draft.setPhase('idle');
      return;
    }
    draft.setPhase('pushed');
    setTimeout(() => draft.setPhase('idle'), 3000);
  };

  const doCommitAndCreatePr = async () => {
    draft.setPhase('committing');
    if (!(await stageAllIfNeeded())) return;
    const commitResult = await git.commit(fullMessage);
    if (!commitResult.success) {
      toast.error(`Failed to commit changes: ${formatErrorType(commitResult.error)} `);
      draft.setPhase('idle');
      return;
    }
    draft.clear();
    if (!autoStage) {
      changesView.setExpanded({ unstaged: true, staged: false, pullRequests: hasPRs });
    }
    draft.setPhase('opening-pr');
    await new Promise((r) => setTimeout(r, 500));
    draft.setPhase('idle');
    void openCreatePrModal({
      projectId,
      taskId,
      repositoryUrl: repositoryUrl ?? '',
      branchName: branchName ?? '',
      draft: false,
      workspaceId,
    });
  };

  const actions = [
    { id: 'commit', label: 'Commit', action: doCommit },
    { id: 'commit-push', label: 'Commit & Push', action: doCommitAndPush },
    ...(canCreatePr
      ? [
          {
            id: 'commit-pr',
            label:
              repository?.providerRepository?.provider === 'gitlab'
                ? 'Commit & Create MR'
                : 'Commit & Create PR',
            action: doCommitAndCreatePr,
          },
        ]
      : []),
  ];

  // A git store call can also reject (a Wire timeout, a dropped connection) instead of
  // returning an error result. Report that too and return to idle, so the card is not left
  // on its spinner; the draft is kept for a retry.
  const runAction = (id: string) => {
    if (draft.phase !== 'idle') return;
    const action = actions.find((a) => a.id === id)?.action;
    void action?.().catch((error: unknown) => {
      toast.error(`Failed to commit changes: ${errorMessage(error)}`);
      draft.setPhase('idle');
    });
  };

  const effectiveAction =
    diffView.effectiveCommitAction === 'commit-pr' && !canCreatePr
      ? 'commit-push'
      : diffView.effectiveCommitAction;

  return (
    <div
      className={cn(
        card({ level: 'elevated-emphasis', radius: 'lg', padding: 'sm' }),
        'mx-2 mb-2 flex shrink-0 flex-col items-center justify-between gap-2'
      )}
    >
      <Input
        placeholder="Commit message"
        className="w-full bg-background"
        value={commitMessage}
        onChange={(e) => draft.setTitle(e.target.value)}
        disabled={isInFlight}
      />
      <Textarea
        placeholder="Description"
        className="w-full bg-background"
        value={description}
        onChange={(e) => draft.setDescription(e.target.value)}
        disabled={isInFlight}
      />
      {phase === 'idle' && (
        <SplitButton
          options={actions.map(({ id, label }) => ({ id, label }))}
          size="sm"
          fullWidth
          disabled={!commitMessage.trim()}
          selectedId={effectiveAction}
          onSelectedChange={(id) =>
            diffView.setCommitAction(id as 'commit' | 'commit-push' | 'commit-pr')
          }
          commitOnSelect={false}
          onAction={runAction}
        />
      )}
      {phase === 'committing' && (
        <StatusRow icon={<Loader2 className="size-4 animate-spin" />} label="Committing…" />
      )}
      {phase === 'opening-pr' && (
        <StatusRow
          icon={<Loader2 className="size-4 animate-spin" />}
          label={
            repository?.providerRepository?.provider === 'gitlab' ? 'Opening MR…' : 'Opening PR…'
          }
        />
      )}
      {(phase === 'commit-only-done' || phase === 'committed') && (
        <StatusRow
          icon={<CheckCircle className="size-4 text-foreground-success" />}
          label="Committed"
        />
      )}
      {phase === 'pushing' && (
        <StatusRow icon={<Loader2 className="size-4 animate-spin" />} label="Pushing…" />
      )}
      {phase === 'pushed' && (
        <StatusRow
          icon={<CheckCircle className="size-4 text-foreground-success" />}
          label="Pushed"
        />
      )}
    </div>
  );
});

function StatusRow({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <div className="flex w-full items-center justify-center gap-2 py-1 text-sm text-foreground-muted">
      {icon}
      <span>{label}</span>
    </div>
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
