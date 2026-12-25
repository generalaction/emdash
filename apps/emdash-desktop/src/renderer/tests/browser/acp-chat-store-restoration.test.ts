import * as chatUi from '@emdash/chat-ui';
import type {
  HistoryPage,
  SessionState,
  TranscriptTurn,
} from '@emdash/core/runtimes/acp/api/client';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { observable, runInAction } from 'mobx';
import { expect, it, vi } from 'vitest';
import { installChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { AcpChatStore } from '@core/features/conversations/browser/acp/acp-chat-store';
import {
  AcpLiveSession,
  AcpStartError,
} from '@core/features/conversations/browser/acp/acp-live-session';
import type { ProjectHostAccessState } from '@core/features/projects/api/browser/stores/project-context';
import { availableHistory, transcriptSnapshot } from './acp-transcript-fixtures';
const fixture = vi.hoisted(() => ({ context: undefined as unknown }));
vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => fixture.context,
}));
vi.mock('@core/primitives/mementos/browser', () => ({
  getMementoClient: () => ({
    reportError: vi.fn(),
    subject: () => ({
      ready: Promise.resolve(),
      isHydrated: true,
      release: async () => {},
      handle: () => ({
        value: { version: '1', text: '', attachments: [] },
        autoPersist: () => () => {},
      }),
    }),
  }),
}));
function remote<T>(initial: T) {
  let value = initial;
  const listeners = new Set<(value: T) => void>();
  return {
    current: () => value,
    onChange(listener: (value: T) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: T) {
      value = next;
      for (const listener of listeners) listener(value);
    },
  };
}
const previous: TranscriptTurn = {
  id: 'previous',
  seq: 0,
  initiator: 'agent',
  items: [
    { kind: 'message', id: 'previous-message', seq: 0, role: 'assistant', text: 'Previous answer' },
  ],
};
const current: TranscriptTurn = {
  id: 'current',
  seq: 1,
  initiator: 'user',
  items: [
    {
      kind: 'message',
      id: 'current-message',
      seq: 0,
      role: 'user',
      text: 'Latest prompt',
      promptId: 'latest',
    },
  ],
};
it.each(['live', 'submitted', 'disposed', 'unavailable', 'reattached'] as const)(
  'installs bootstrap history without losing newer state: %s',
  async (mode) => {
    installChatUiRuntime(chatUi);
    const context = chatUi.createChatContext();
    fixture.context = context;
    const history = deferred<HistoryPage>();
    const state: SessionState = {
      lifecycle: 'ready',
      activeTurnId: mode === 'live' ? current.id : null,
      transcript: transcriptSnapshot(mode === 'live' ? current : null),
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: mode === 'live',
      backgroundAgentCount: 0,
      isGenerating: mode === 'live',
      canSubmit: true,
      canCancel: mode === 'live',
    };
    const live = {
      sessionState: remote(state),
      plan: remote(null),
      config: remote({
        availableCommands: [],
        options: [],
      }),
      usage: remote(null),
      terminals: remote([]),
      mcpServers: remote([]),
      startSession: vi.fn(async () => ok({ sessionId: 'session-1' })),
      loadHistory: vi.fn(async () => ok(await history.promise)),
      sendPrompt: vi.fn(async () => ok({ queued: false })),
      usable: true,
      revalidate: vi.fn(async () => {}),
      dispose: vi.fn(),
    };
    const create = vi
      .spyOn(AcpLiveSession, 'create')
      .mockResolvedValue(live as unknown as AcpLiveSession);
    const hostState = observable.box<ProjectHostAccessState>({ kind: 'ready', hostGeneration: 1 });
    const store = new AcpChatStore('conversation-restore', 'project-restore', 'task-restore', {
      get state() {
        return hostState.get();
      },
      liveAction: { kind: 'enabled' },
    } as never);
    const parent = document.createElement('div');
    parent.style.cssText = 'position:fixed;top:0;left:0;width:800px;height:600px';
    document.body.append(parent);
    const view = chatUi.createChatView({ context, state: store.chatState, parent });
    let disposed = false;
    try {
      store.bootstrap();
      await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledOnce());
      if (mode === 'live') {
        await vi.waitFor(() =>
          expect(parent.querySelector('[data-user-card="current-message"]')).not.toBeNull()
        );
      }
      if (mode === 'submitted') store.submitPrompt('Latest prompt');
      const replacement = { ...previous, id: 'replacement-history' };
      if (mode === 'reattached') {
        const nextLive = {
          ...live,
          loadHistory: vi.fn(async () => ok(availableHistory([replacement]))),
        };
        create.mockResolvedValueOnce(nextLive as unknown as AcpLiveSession);
        runInAction(() => hostState.set({ kind: 'ready', hostGeneration: 2 }));
        await vi.waitFor(() =>
          expect(store.chatState.transcript.state.committedTurns).toEqual([replacement])
        );
      }
      if (mode === 'disposed') {
        view.dispose();
        store.dispose();
        disposed = true;
      }
      history.resolve(
        mode === 'unavailable' ? { kind: 'unavailable' } : availableHistory([previous])
      );
      await vi.waitFor(() => expect(live.loadHistory).toHaveResolvedTimes(1));
      if (mode === 'disposed') {
        expect(store.chatState.transcript.state.committedTurns).toEqual([]);
      } else if (mode === 'reattached') {
        expect(store.chatState.transcript.state.committedTurns).toEqual([replacement]);
      } else if (mode === 'unavailable') {
        expect(store.historyKnown).toBe(false);
        expect(store.loadError).not.toBeNull();
      } else {
        await vi.waitFor(() => expect(store.historyLoading).toBe(false));
        expect(store.chatState.transcript.state.committedTurns).toEqual([previous]);
        if (mode === 'live') {
          expect(store.chatState.transcript.state.activeTurnSnapshot?.id).toBe(current.id);
          expect(parent.querySelector('[data-user-card="current-message"]')).not.toBeNull();
        } else {
          expect(store.chatState.session.state.pendingPrompt?.text).toBe('Latest prompt');
        }
      }
    } finally {
      history.resolve(availableHistory());
      if (!disposed) {
        view.dispose();
        store.dispose();
      }
      context.dispose();
      parent.remove();
      create.mockRestore();
    }
  }
);

const idle: SessionState = {
  lifecycle: 'ready',
  activeTurnId: null,
  transcript: transcriptSnapshot(null),
  pendingPermissions: [],
  lastStopReason: null,
  lastTurnErrored: false,
  queuedPrompts: [],
  agentTurnActive: false,
  backgroundAgentCount: 0,
  isGenerating: false,
  canSubmit: true,
  canCancel: false,
};

function liveSession() {
  return {
    sessionState: remote(idle),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    startSession: vi.fn(async () => ok({ sessionId: 'session-1' })),
    loadHistory: vi.fn(async () => ok<HistoryPage>(availableHistory())),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
}

function observableHost(initial: ProjectHostAccessState) {
  const state = observable.box(initial);
  return {
    set: (next: ProjectHostAccessState) => runInAction(() => state.set(next)),
    access: {
      get state() {
        return state.get();
      },
      get liveAction() {
        return { kind: state.get().kind === 'ready' ? 'enabled' : 'disabled' };
      },
    } as never,
  };
}

it('saves queued prompts on close for a chat opened before the host was ready', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  const host = observableHost({
    kind: 'degraded',
    situation: 'recovering',
    recovery: 'automatic',
  });
  const manager = {
    conversations: new Map([
      ['conversation-restore', { data: { projectId: 'project-restore', taskId: 'task-restore' } }],
    ]),
    pendingAcpReturns: new Map(),
    localAcpGeneration: 1,
    hostAccess: host.access,
  };
  const registry = vi.spyOn(conversationRegistry, 'get').mockReturnValue(manager as never);
  const live = liveSession();
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValue(live as unknown as AcpLiveSession);
  const store = new AcpChatStore(
    'conversation-restore',
    'project-restore',
    'task-restore',
    host.access
  );
  try {
    store.bootstrap();
    await vi.waitFor(() => expect(store.loadError?.kind).toBe('unavailable'));
    host.set({ kind: 'ready', hostGeneration: 1 });
    await vi.waitFor(() => expect(store.historyLoading).toBe(false));
    expect(store.loadError).toBeNull();
    live.sessionState.set({
      ...idle,
      queuedPrompts: [{ id: 'queued', text: 'next', createdAt: 0, updatedAt: 0 }],
    });

    store.rememberQueuedPrompts();
    expect([...manager.pendingAcpReturns.keys()]).toEqual(['conversation-restore']);
  } finally {
    store.dispose();
    context.dispose();
    create.mockRestore();
    registry.mockRestore();
  }
});

it('clears historyLoading when recovery fails during first load, so Retry works', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  const history = deferred<HistoryPage>();
  const live = liveSession();
  live.loadHistory.mockImplementation(async () => ok(await history.promise));
  live.revalidate.mockRejectedValue(new AcpStartError({ type: 'auth_required' }));
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValueOnce(live as unknown as AcpLiveSession)
    .mockResolvedValueOnce(liveSession() as unknown as AcpLiveSession);
  const host = observableHost({ kind: 'ready', hostGeneration: 1 });
  const store = new AcpChatStore(
    'conversation-restore',
    'project-restore',
    'task-restore',
    host.access
  );
  try {
    store.bootstrap();
    await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledOnce());
    host.set({ kind: 'ready', hostGeneration: 2 });
    await vi.waitFor(() => expect(store.loadError?.kind).toBe('auth_required'));
    expect(store.historyLoading).toBe(false);

    store.retry();
    await vi.waitFor(() => expect(store.loadError).toBeNull());
    await vi.waitFor(() => expect(store.historyKnown).toBe(true));
  } finally {
    history.resolve(availableHistory());
    store.dispose();
    context.dispose();
    create.mockRestore();
  }
});
