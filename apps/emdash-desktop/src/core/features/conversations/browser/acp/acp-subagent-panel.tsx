import type { ChatCommands } from '@emdash/chat-ui';
import type { ChatView } from '@emdash/chat-ui';
import { observer } from 'mobx-react-lite';
import { useCallback, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChatTranscript } from '@core/features/conversations/api/browser/chat/chat-transcript';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import type { AcpSubagentTabResource } from './acp-subagent-tab-provider';
import { ACP_SUBAGENT_TAB_KIND, openSubagentTab } from './acp-subagent-tabs';
import { useAgentIconSrc } from './agent-icon-src';
import { SubagentFooter } from './subagent-footer';
import { createTranscriptFileCommands } from './transcript-file-commands';

/**
 * The read-only transcript of the active subagent tab. The composer's place shows who ran the
 * subagent and for how long; there is no prompting.
 */
export const AcpSubagentPanel = observer(function AcpSubagentPanel() {
  const { pane } = usePaneContext();
  const activeTab = pane.resolvedTabs.find((t) => t.isActive && t.kind === ACP_SUBAGENT_TAB_KIND);
  const resource = activeTab ? (activeTab.resource as AcpSubagentTabResource) : null;
  const store = resource?.store ?? null;
  const providerId = store
    ? conversationRegistry.get(store.taskId)?.conversations.get(store.conversationId)?.data
        .providerId
    : undefined;
  const iconSrc = useAgentIconSrc(providerId);
  const [footerSlot, setFooterSlot] = useState<HTMLElement | null>(null);
  const handleReady = useCallback((view: ChatView) => setFooterSlot(view.composerSlot), []);

  const commands = useMemo<ChatCommands>(() => {
    if (!store) return {};
    const files = createTranscriptFileCommands({
      projectId: store.projectId,
      taskId: store.taskId,
    });
    return {
      classifyLink: files.classifyLink,
      onOpenFile: files.onOpenFile,
      // A subagent's own subagents open in their own tabs.
      onOpenSubagent: ({ sessionId, title }) =>
        openSubagentTab(store.projectId, store.taskId, {
          conversationId: store.conversationId,
          sessionId,
          title,
        }),
      subagentIcon: () => iconSrc,
    };
  }, [store, iconSrc]);

  if (!store) return null;

  const transcript = store.chatState.transcript.state;
  const empty = transcript.displayTurns.length === 0 && transcript.activeTurnSnapshot === null;
  return (
    <div className="surface-paper relative h-full overflow-hidden bg-(--em-surface)">
      <ChatTranscript
        context={store.chatContext}
        state={store.chatState}
        composer="slot"
        stickToBottom
        commands={commands}
        onReady={handleReady}
        style={{ position: 'absolute', inset: 0 }}
      />
      {footerSlot &&
        createPortal(
          <SubagentFooter iconSrc={iconSrc} config={store.config} info={store.info} />,
          footerSlot
        )}
      {store.historyDropped ? (
        <p
          role="status"
          className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-foreground-muted"
        >
          This subagent’s history was dropped to save memory.
        </p>
      ) : empty && (store.loading || store.unavailable) ? (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-foreground-muted">
          {store.loading ? (
            'Loading subagent…'
          ) : (
            <span>
              This subagent isn’t available.{' '}
              <button type="button" className="underline" onClick={() => resource?.retry()}>
                Retry
              </button>
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
});
