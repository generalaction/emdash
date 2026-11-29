import { reaction } from 'mobx';
import { act, forwardRef, useImperativeHandle, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PtySession } from '@core/features/terminals/api/browser/pty/pty-session';
import { ConversationsPanel } from './conversations-panel';

// The TUI-agent view's own focus logic runs for real against a real PtySession re-attach; the
// task, pane and settings context around it are stubbed, and xterm is a focusable textarea.
const state = vi.hoisted(() => ({ session: null as unknown }));

vi.mock('@core/features/terminals/contributions/browser/pty/pty-pane', () => ({
  PtyPane: forwardRef<{ focus: () => void }, { sessionId: string }>(function PtyPane(
    { sessionId },
    ref
  ) {
    const input = useRef<HTMLTextAreaElement>(null);
    useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }));
    return <textarea ref={input} data-testid="agent-input" data-session={sessionId} />;
  }),
}));
vi.mock('@core/features/terminals/contributions/browser/pty/pane-sizing-context', () => ({
  PaneSizingContextProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@core/features/terminals/api/browser/pty/use-terminal-search', () => ({
  useTerminalSearch: () => ({
    isSearchOpen: false,
    searchQuery: '',
    searchStatus: null,
    searchInputRef: { current: null },
    openSearch: () => {},
    closeSearch: () => {},
    handleSearchQueryChange: () => {},
    stepSearch: () => {},
  }),
}));
vi.mock('@core/features/terminals/contributions/browser/pty/terminal-search-overlay', () => ({
  TerminalSearchOverlay: () => null,
}));
vi.mock('@core/features/tasks/contributions/browser/context-bar', () => ({
  ContextBar: () => null,
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));
vi.mock('@core/features/tasks/api/browser/hooks/use-is-active-task', () => ({
  useIsActiveTask: () => true,
}));
vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({ value: { hideContextBar: true } }),
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => null },
}));
const conversation = {
  data: { id: 'conversation-1' },
  seen: true,
  markSeen: () => {},
  clearWorking: () => {},
};
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({
    pane: {
      resolvedTabs: [{ kind: 'conversation', resource: { store: conversation } }],
    },
  }),
}));
vi.mock('./pane-selectors', () => ({
  activeConversationResource: () => ({ store: conversation }),
  activeConversationId: () => 'conversation-1',
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => ({ focusedRegion: 'other', setFocusedRegion: () => {} }),
  useWorkspaceId: () => 'workspace-1',
  useConversations: () => ({ sessions: new Map([['conversation-1', state.session]]) }),
}));

function agentInput(): HTMLTextAreaElement | null {
  return document.querySelector('[data-testid="agent-input"]');
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  }
}

describe('ConversationsPanel focus across a session re-attach (#3452)', () => {
  let host: HTMLDivElement;
  let outside: HTMLButtonElement;
  let root: Root;
  let session: PtySession;

  beforeEach(async () => {
    host = document.createElement('div');
    host.style.height = '400px';
    outside = document.createElement('button');
    outside.textContent = 'elsewhere';
    document.body.append(outside, host);
    session = new PtySession('agent-session-1', undefined, undefined, undefined, {
      connect: () => () => {},
      sendInput: () => {},
    });
    state.session = session;
    await session.connect();
    root = createRoot(host);
    await act(async () => {
      root.render(<ConversationsPanel />);
    });
    await settle();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    session.dispose();
    host.remove();
    outside.remove();
  });

  /** The production re-attach after a Host generation change: ready -> connecting -> ready. */
  async function reattach(): Promise<void> {
    const before = agentInput();
    const statuses: string[] = [];
    const stop = reaction(
      () => session.status,
      (status) => statuses.push(status)
    );
    await act(async () => {
      await session.refreshAttachment();
    });
    await settle();
    stop();
    // The session really re-attached, and the agent terminal stayed mounted throughout so keys
    // typed meanwhile are held (#3459).
    expect(statuses).toEqual(['connecting', 'ready']);
    expect(agentInput()).toBe(before);
  }

  it('returns focus to the agent terminal after it is remounted', async () => {
    expect(session.status).toBe('ready');
    agentInput()?.focus();
    expect(document.activeElement).toBe(agentInput());

    await reattach();

    expect(agentInput()).not.toBeNull();
    expect(document.activeElement).toBe(agentInput());
  });

  it('does not take focus when the agent terminal did not have it', async () => {
    outside.focus();

    await reattach();

    expect(document.activeElement).toBe(outside);
  });
});
