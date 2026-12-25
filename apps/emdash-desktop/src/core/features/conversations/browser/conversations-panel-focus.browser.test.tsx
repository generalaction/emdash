import { reaction } from 'mobx';
import { act, forwardRef, useImperativeHandle, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PtySession,
  REFUSED_BURST_PAUSE_MS,
} from '@core/features/terminals/api/browser/pty/pty-session';
import { ConversationsPanel } from './conversations-panel';

// The TUI-agent view's own focus logic runs for real against a real PtySession re-attach; the
// task, pane and settings context around it are stubbed, and xterm is a focusable textarea.
const state = vi.hoisted(() => ({
  session: null as unknown,
  onInterruptPress: undefined as (() => void) | undefined,
  hostReady: true,
  attachFails: false,
  now: 10_000,
  sent: [] as string[],
}));

vi.mock('@core/features/terminals/contributions/browser/pty/pty-pane', () => ({
  PtyPane: forwardRef<{ focus: () => void }, { sessionId: string; onInterruptPress?: () => void }>(
    function PtyPane({ sessionId, onInterruptPress }, ref) {
      state.onInterruptPress = onInterruptPress;
      const input = useRef<HTMLTextAreaElement>(null);
      useImperativeHandle(ref, () => ({ focus: () => input.current?.focus() }));
      return <textarea ref={input} data-testid="agent-input" data-session={sessionId} />;
    }
  ),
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
const clearWorking = vi.hoisted(() => vi.fn());
const conversation = {
  data: { id: 'conversation-1' },
  seen: true,
  markSeen: () => {},
  clearWorking,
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
    clearWorking.mockClear();
    state.hostReady = true;
    state.attachFails = false;
    state.now = 10_000;
    state.sent = [];
    session = new PtySession(
      'agent-session-1',
      undefined,
      undefined,
      undefined,
      {
        connect: () => {
          if (state.attachFails) throw new Error('attach failed');
          return () => {};
        },
        sendInput: (data) => state.sent.push(data),
      },
      () => state.hostReady,
      { now: () => state.now }
    );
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
    // The session really re-attached, and the agent terminal stayed mounted throughout (#3459).
    expect(statuses).toEqual(['connecting', 'ready']);
    expect(agentInput()).toBe(before);
  }

  /** An attach that fails, then a retry that succeeds: the terminal is unmounted in between. */
  async function reattachAfterFailure(): Promise<void> {
    const before = agentInput();
    state.attachFails = true;
    await act(async () => {
      await expect(session.refreshAttachment()).rejects.toThrow('attach failed');
    });
    await settle();
    expect(session.status).toBe('disconnected');
    expect(agentInput()).toBeNull();

    state.attachFails = false;
    await act(async () => {
      await session.connect();
    });
    await settle();
    expect(session.status).toBe('ready');
    expect(agentInput()).not.toBe(before);
  }

  it('returns focus to the agent terminal after it is remounted', async () => {
    expect(session.status).toBe('ready');
    agentInput()?.focus();
    expect(document.activeElement).toBe(agentInput());

    await reattachAfterFailure();

    expect(agentInput()).not.toBeNull();
    expect(document.activeElement).toBe(agentInput());
  });

  it('does not take focus when the agent terminal did not have it', async () => {
    outside.focus();

    await reattach();

    expect(document.activeElement).toBe(outside);
  });

  it('only clears agent working status on Escape when Escape is actually accepted by the PTY (#3489)', async () => {
    // Outage drops typed input and arms the post-recovery refused-burst guard.
    state.hostReady = false;
    session.pty?.reportDroppedInput('stop');
    state.hostReady = true;
    state.now += 100;

    // Escape right after recovery is refused by PtySession, so the panel must NOT mark the agent idle.
    state.onInterruptPress?.();
    session.pty?.sendInput('\x1b');
    expect(clearWorking).not.toHaveBeenCalled();
    expect(state.sent).toEqual([]);

    // After the quiet period expires, Escape reaches the PTY and clears working status.
    state.now += REFUSED_BURST_PAUSE_MS;
    state.onInterruptPress?.();
    session.pty?.sendInput('\x1b');
    expect(clearWorking).toHaveBeenCalledOnce();
    expect(state.sent).toEqual(['\x1b']);
  });
});
