import {
  splitPanePanelId,
  type TabDescriptor,
  type TaskDiffSelectionState,
  type TaskPaneLayoutState,
} from '@core/features/tasks/contributions/mementos';
import { resolveWorkspacePath } from '@core/features/workspaces/api/browser/workspace-path';
import type { MementoLayoutStorage } from '@core/primitives/mementos/browser';

export function sanitizeDiffSelection(
  value: TaskDiffSelectionState,
  validPaths: ReadonlySet<string>
): TaskDiffSelectionState {
  const activeFile = value.activeFile;
  if (!activeFile || activeFile.group === 'git' || activeFile.group === 'pr') return value;
  if (
    (activeFile.group === 'disk' || activeFile.group === 'staged') &&
    !validPaths.has(activeFile.path)
  ) {
    return { ...value, activeFile: undefined };
  }
  return value;
}

/**
 * Resolves persisted file-tab paths to absolute runtime identity. Diff-tab
 * paths are already validated checkout-relative GitFilePaths and pass through.
 */
export function resolvePaneLayoutFilePaths(
  value: TaskPaneLayoutState,
  workspacePath: string
): TaskPaneLayoutState {
  return {
    ...value,
    groups: value.groups.map((group) => ({
      ...group,
      tabManager: {
        ...group.tabManager,
        tabs: group.tabManager.tabs.map((tab) => resolveTabDescriptorPath(tab, workspacePath)),
      },
    })),
  };
}

function resolveTabDescriptorPath(tab: TabDescriptor, workspacePath: string): TabDescriptor {
  if (tab.kind === 'file') {
    return { ...tab, path: resolveWorkspacePath(workspacePath, tab.path) };
  }
  return tab;
}

/**
 * Drops every persisted panel-layout entry that references a destroyed
 * split-pane group, so a later re-split (new group id) starts fresh from
 * defaults instead of accreting dead entries.
 *
 * Storage entry keys are library-internal
 * (`react-resizable-panels:${groupId}:${panelIds...}`), so an entry
 * references the pane group iff its `pane:${paneGroupId}` panel id appears as
 * a `:`-delimited segment. Pane group ids are UUIDs of fixed length, so a
 * substring match cannot hit a different group.
 */
export function deleteSplitPaneLayoutEntries(
  storage: Pick<MementoLayoutStorage, 'deleteEntry'>,
  entryKeys: readonly string[],
  paneGroupId: string
): void {
  const needle = `:${splitPanePanelId(paneGroupId)}`;
  for (const key of entryKeys) {
    if (key.includes(needle)) storage.deleteEntry(key);
  }
}

/**
 * Returns the conversationId of the active ACP chat tab in a persisted pane
 * layout snapshot, if any. Used to prefetch cached transcript history in
 * parallel with conversation-list hydration during cold task opens.
 */
export function findActiveAcpConversationId(value: TaskPaneLayoutState): string | null {
  const activeGroup =
    value.groups.find((group) => group.groupId === value.activeGroupId) ?? value.groups[0];
  if (!activeGroup) return null;
  const activeTab =
    activeGroup.tabManager.tabs.find((tab) => tab.tabId === activeGroup.tabManager.activeTabId) ??
    activeGroup.tabManager.tabs[0];
  return activeTab?.kind === 'acp-chat' ? activeTab.conversationId : null;
}

/** Drops chat and subagent tabs whose conversation no longer exists. */
export function sanitizePaneLayoutConversations(
  value: TaskPaneLayoutState,
  conversationIds: ReadonlySet<string>
): TaskPaneLayoutState {
  const groups = value.groups.map((group) => {
    const tabs = group.tabManager.tabs.filter(
      (tab) =>
        (tab.kind !== 'conversation' && tab.kind !== 'acp-chat' && tab.kind !== 'acp-subagent') ||
        conversationIds.has(tab.conversationId)
    );
    const activeTabId =
      group.tabManager.activeTabId && tabs.some((tab) => tab.tabId === group.tabManager.activeTabId)
        ? group.tabManager.activeTabId
        : tabs[0]?.tabId;
    return {
      ...group,
      tabManager: {
        ...group.tabManager,
        tabs,
        activeTabId,
      },
    };
  });
  const activeGroupId = groups.some((group) => group.groupId === value.activeGroupId)
    ? value.activeGroupId
    : groups[0]?.groupId;
  return {
    ...value,
    groups,
    activeGroupId: activeGroupId ?? value.activeGroupId,
  };
}
