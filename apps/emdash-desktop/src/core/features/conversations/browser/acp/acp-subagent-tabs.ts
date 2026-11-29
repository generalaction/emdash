import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';

export const ACP_SUBAGENT_TAB_KIND = 'acp-subagent';

export interface AcpSubagentOpenArgs {
  conversationId: string;
  sessionId: string;
  title?: string;
}

/** Opens (or focuses) the read-only tab of subagent `sessionId` of a conversation. */
export function openSubagentTab(
  projectId: string,
  taskId: string,
  args: AcpSubagentOpenArgs
): void {
  getTaskComposition(projectId, taskId)?.paneLayout.open(
    ACP_SUBAGENT_TAB_KIND,
    { ...args },
    { preview: false }
  );
}

interface SubagentTabLayout {
  readonly groups: ReadonlyArray<{
    readonly pane: {
      readonly resolvedTabs: ReadonlyArray<{ tabId: string; kind: string; resource: unknown }>;
      closeTab(tabId: string): void;
    };
  }>;
}

/** Closes every subagent tab of `conversationId`, in every pane of the task. */
export function closeSubagentTabs(projectId: string, taskId: string, conversationId: string): void {
  const layout = getTaskComposition(projectId, taskId)?.paneLayout;
  if (layout) closeSubagentTabsIn(layout, conversationId);
}

export function closeSubagentTabsIn(layout: SubagentTabLayout, conversationId: string): void {
  for (const { pane } of layout.groups) {
    for (const tab of pane.resolvedTabs) {
      if (tab.kind !== ACP_SUBAGENT_TAB_KIND) continue;
      const resource = tab.resource as { store?: { conversationId?: string } };
      if (resource.store?.conversationId === conversationId) pane.closeTab(tab.tabId);
    }
  }
}
