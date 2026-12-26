import { ContextMenu, toast } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import { usePromptLibrary } from '@core/features/library/api/browser/prompts/use-prompt-library';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { draftCommentsStoreToken } from '@core/features/source-control/contributions/browser/task-stores';
import {
  getRegisteredTaskData,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { AddContextPopover } from '@core/features/tasks/browser/context-bar/add-context-popover';
import {
  buildTaskContextActions,
  buildTerminalOutputContextActions,
  readContextActionText,
  type ContextAction,
} from '@core/features/tasks/browser/context-bar/context-actions';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import { pastePromptInjection } from '@core/features/terminals/api/browser/pty/prompt-injection';
import { readPtySessionOutput } from '@core/features/terminals/api/browser/pty/terminal-output';
import {
  useConversations,
  useTaskComposition,
  useTerminals,
} from '@core/features/workbench/api/browser/task-composition-context';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';

interface ContextBarProps {
  conversationId: string | undefined;
  hideTrigger?: boolean;
}

export const ContextBar = observer(function ContextBar({
  conversationId,
  hideTrigger = false,
}: ContextBarProps) {
  const { projectId, taskId } = useTaskViewContext();
  const { paneId } = usePaneContext();
  const taskView = useTaskComposition();
  const conversations = useConversations();
  const terminals = useTerminals();
  const { update: updateInterfaceSettings, isSaving: isSavingInterfaceSettings } =
    useAppSettingsKey('interface');
  const task = getRegisteredTaskData(projectId, taskId);
  const draftComments = getTaskStore(projectId, taskId)?.get(draftCommentsStoreToken);
  const { value: promptLibrary, isSaving: isSavingPromptLibrary } = usePromptLibrary();
  const activeSession = conversationId ? conversations.sessions.get(conversationId) : undefined;
  const activeConversationStore = conversationId
    ? conversations.conversations.get(conversationId)
    : undefined;
  const activeSessionId = activeSession?.sessionId;
  const hostDisabledReason = projectAvailabilityUi.getLiveActionDisabledReason(projectId);
  const canApplyContext = Boolean(activeSessionId) && !hostDisabledReason;
  const hasConversation = conversations.conversations.size > 0;
  const [menuOpen, setMenuOpen] = useState(false);

  const terminalActions = buildTerminalOutputContextActions(
    Array.from(terminals.terminals.values(), ({ data }) => ({
      id: data.id,
      name: data.name,
      readOutput: async () => {
        const session = terminals.sessions.get(data.id);
        return session ? readPtySessionOutput(session) : '';
      },
    }))
  );
  const actions = buildTaskContextActions(
    task?.linkedIssue,
    draftComments?.comments ?? [],
    promptLibrary,
    terminalActions
  );

  const isActivePane = taskView.paneLayout.activePaneId === paneId;
  const hasVisibleContextBar = Boolean(draftComments && hasConversation && actions.length > 0);
  const popoverActions = canApplyContext ? actions : [];

  const handleApplyAction = async (action: ContextAction, opts?: { andSend?: boolean }) => {
    if (!activeSessionId) return;
    let text: string;
    try {
      text = await readContextActionText(action);
    } catch (error) {
      toast.error('Could not add context', {
        description: error instanceof Error ? error.message : 'Please try again.',
      });
      return;
    }
    if (!text) return;

    let accepted = false;
    await pastePromptInjection({
      providerId: activeConversationStore?.data.providerId,
      text,
      forceBracketedPaste: true,
      sendInput: async (data) => {
        await activeSession?.connect();
        accepted = Boolean(activeSession?.pty && activeSession.canAcceptUserInput());
        // A refused paste still goes to the session, which tells the user it was refused.
        activeSession?.pty?.sendInput(data);
      },
    });

    // The comments exist only here: remove them only once the agent took them, and keep any
    // added or edited while the session was connecting.
    if (accepted && action.kind === 'draft-comments') {
      draftComments?.deleteSent(action.comments);
    }

    if (accepted && opts?.andSend) {
      await activeSession?.connect();
      activeSession?.pty?.sendInput('\r');
    }

    activeSession?.pty?.terminal.focus();
  };

  const hideContextBar = () => {
    updateInterfaceSettings({ hideContextBar: true });
    setMenuOpen(false);
  };

  const contextPopover = (
    <AddContextPopover
      actions={hideTrigger ? popoverActions : actions}
      disabled={!canApplyContext || isSavingPromptLibrary}
      emptyMessage={canApplyContext ? undefined : (hostDisabledReason ?? 'No active sessions')}
      hideTrigger={hideTrigger}
      hotkeyEnabled={hideTrigger ? true : undefined}
      isActivePane={isActivePane}
      onApplyAction={handleApplyAction}
      side="top"
    />
  );

  if (hideTrigger) {
    return <div className="relative h-0 w-full overflow-visible">{contextPopover}</div>;
  }

  if (!hasVisibleContextBar) return null;

  return (
    <ContextMenu.Root open={menuOpen} onOpenChange={setMenuOpen}>
      <ContextMenu.Trigger>
        <div className="flex w-full items-center justify-center px-4 pb-2">{contextPopover}</div>
      </ContextMenu.Trigger>
      <ContextMenu.Content finalFocus={false}>
        <ContextMenu.Item disabled={isSavingInterfaceSettings} onClick={hideContextBar}>
          Hide context bar
        </ContextMenu.Item>
      </ContextMenu.Content>
    </ContextMenu.Root>
  );
});
