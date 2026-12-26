import { Button, Tooltip } from '@emdash/ui/react/primitives';
import { ArrowDown, ArrowUp, GitBranch, RefreshCcw } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import {
  asAvailableProject,
  getProjectStore,
  projectDisplayName,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import { getTaskGitCheckoutStore } from '@core/features/source-control/api/browser/stores/task-source-control-selectors';
import { useGitActions } from '@core/features/source-control/api/browser/use-git-actions';
import { getTaskStore } from '@core/features/tasks/api/browser/task-state/task-selectors';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { getBranchTooltipText, getPublishTooltipText } from './git-status-tooltips';

export function shouldOfferAddRemoteButton(
  remoteCount: number,
  pushRemoteProvenanceKind: string | undefined,
  remotesKnown = true
): boolean {
  return remotesKnown && (remoteCount === 0 || pushRemoteProvenanceKind === 'broken-setting');
}

export const GitStatusSection = observer(function GitStatusSection() {
  const { projectId, taskId } = useTaskViewContext();
  const workspaceId = getTaskStore(projectId, taskId)?.workspaceId;
  const git = getTaskGitCheckoutStore(projectId, taskId);
  const headDisplay = git?.headDisplay ?? null;
  const headKind = git?.headKind ?? 'branch';
  const isDetached = headKind === 'detached';
  const project = getProjectStore(projectId);
  const projectName = projectDisplayName(project) ?? 'repository';
  const context = asAvailableProject(project);
  const hostActionReason = context
    ? projectAvailabilityUi.getLiveActionDisabledReason(projectId)
    : 'Unavailable until access to this Project is restored.';
  const hostActionDisabled = hostActionReason !== null;
  const repositoryStore = getGitRepositoryStore(projectId);
  const openAddRemoteModal = useOpenModal('addRemoteModal');

  const {
    isPublished,
    aheadCount,
    behindCount,
    upstreamGone,
    fetch,
    pull,
    push,
    publish,
    isPublishing,
    remotesKnown,
    remotesLoading,
    isFetching,
    isPulling,
    isPushing,
  } = useGitActions(projectId, taskId);
  const remotesUnavailableLabel = remotesLoading ? 'Checking remotes…' : 'Could not load remotes';
  const shouldOfferAddRemote = shouldOfferAddRemoteButton(
    repositoryStore?.remotes.length ?? 0,
    repositoryStore?.effectiveGitSettings.pushRemote.provenance.kind,
    remotesKnown
  );

  const handlePublishClick = () => {
    if (hostActionDisabled || !headDisplay || headKind !== 'branch' || !workspaceId) return;
    if (shouldOfferAddRemote) {
      void openAddRemoteModal({
        projectId,
        projectName,
        workspaceId,
      });
      return;
    }
    publish();
  };

  return (
    <Tooltip.Provider>
      <div className="flex flex-col gap-2 border-t border-border p-2">
        <div className="flex items-center justify-between gap-2 text-foreground-muted">
          <Tooltip.Root>
            <Tooltip.Trigger className="flex min-w-0 items-center gap-2">
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate text-xs">{headDisplay}</span>
            </Tooltip.Trigger>
            <Tooltip.Content side="bottom">
              {getBranchTooltipText(headDisplay, headKind)}
            </Tooltip.Content>
          </Tooltip.Root>
          <div className="flex items-center gap-1">
            {isPublished && !isDetached ? (
              <>
                <Tooltip.Root>
                  <Tooltip.Trigger
                    render={
                      <Button
                        variant="secondary"
                        size="xs"
                        icon
                        disabled={isFetching}
                        aria-disabled={hostActionDisabled}
                        aria-description={hostActionReason ?? undefined}
                        onClick={() => {
                          if (!hostActionDisabled) fetch();
                        }}
                      >
                        <RefreshCcw className="size-3" />
                      </Button>
                    }
                  />
                  <Tooltip.Content>
                    {hostActionReason ?? (isFetching ? 'Fetching...' : 'Fetch changes')}
                  </Tooltip.Content>
                </Tooltip.Root>
                <Tooltip.Root>
                  <Tooltip.Trigger
                    render={
                      <Button
                        variant="secondary"
                        size="xs"
                        icon
                        disabled={isPulling || behindCount === 0}
                        aria-disabled={hostActionDisabled}
                        aria-description={hostActionReason ?? undefined}
                        onClick={() => {
                          if (!hostActionDisabled) pull();
                        }}
                      >
                        <ArrowDown className="size-3" />
                      </Button>
                    }
                  />
                  <Tooltip.Content>
                    {hostActionReason ??
                      (isPulling
                        ? 'Pulling...'
                        : behindCount === 0
                          ? 'Nothing to pull'
                          : 'Pull changes')}
                  </Tooltip.Content>
                </Tooltip.Root>
                <Tooltip.Root>
                  <Tooltip.Trigger
                    render={
                      <Button
                        variant="secondary"
                        size="xs"
                        icon
                        disabled={isPushing || (aheadCount === 0 && !upstreamGone)}
                        aria-disabled={hostActionDisabled}
                        aria-description={hostActionReason ?? undefined}
                        onClick={() => {
                          if (!hostActionDisabled) push();
                        }}
                      >
                        <ArrowUp className="size-3" />
                      </Button>
                    }
                  />
                  <Tooltip.Content>
                    {hostActionReason ??
                      (isPushing
                        ? 'Pushing...'
                        : upstreamGone
                          ? 'Push to create the missing remote branch'
                          : aheadCount === 0
                            ? 'Nothing to push'
                            : 'Push changes')}
                  </Tooltip.Content>
                </Tooltip.Root>
              </>
            ) : (
              headKind !== 'detached' && (
                <Tooltip.Root>
                  <Tooltip.Trigger
                    render={
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={
                          isPublishing || !headDisplay || headKind !== 'branch' || !remotesKnown
                        }
                        aria-disabled={hostActionDisabled}
                        aria-description={hostActionReason ?? undefined}
                        onClick={handlePublishClick}
                      >
                        <ArrowUp className="size-3" />
                        {isPublishing
                          ? 'Publishing...'
                          : shouldOfferAddRemote
                            ? 'Add Remote'
                            : 'Publish'}
                      </Button>
                    }
                  />
                  <Tooltip.Content>
                    {hostActionReason ??
                      (!remotesKnown
                        ? remotesUnavailableLabel
                        : getPublishTooltipText({
                            isPublishing,
                            headDisplay,
                            headKind,
                            shouldOfferAddRemote,
                          }))}
                  </Tooltip.Content>
                </Tooltip.Root>
              )
            )}
          </div>
        </div>
        {!isPublished && !isDetached && !remotesKnown ? (
          <p role="status" className="text-xs text-foreground-muted">
            {remotesUnavailableLabel}
          </p>
        ) : null}
      </div>
    </Tooltip.Provider>
  );
});
