import * as chatUi from '@emdash/chat-ui';
import type {
  HistoryPage,
  SessionState,
  TranscriptTurn,
} from '@emdash/core/runtimes/acp/api/client';
import { ok, type Result } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { observable, runInAction } from 'mobx';
import { expect, it, vi } from 'vitest';
import {
  clearPrefetchedAcpHistory,
  prefetchAcpCachedHistory,
} from '@core/features/conversations/api/browser/acp-transcript-prefetch';
import { installChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { AcpChatStateCache } from '@core/features/conversations/browser/acp/acp-chat-state-cache';
import { AcpChatStore } from '@core/features/conversations/browser/acp/acp-chat-store';
import { AcpLiveSession } from '@core/features/conversations/browser/acp/acp-live-session';
import type { ProjectHostAccessState } from '@core/features/projects/api/browser/stores/project-context';
import { availableHistory, transcriptSnapshot } from './acp-transcript-fixtures';
const fixture = vi.hoisted(() => ({
  context: undefined as unknown,
  getCachedHistory: vi.fn(async () => null as unknown),
}));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({
    acp: { getCachedHistory: fixture.getCachedHistory },
    attachments: {},
  }),
}));
vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => fixture.context,
}));
vi.mock('@core/primitives/mementos/browser', () => ({
  getMementoClient: () => ({
    reportError: vi.fn(),
    subject: () => ({
      ready: Promise.resolve(),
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

it('records started sessionId in conversationRegistry so reopening does not flash empty composer', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  const entry = observable({
    data: {
      id: 'conv-reopen',
      projectId: 'project-reopen',
      taskId: 'task-reopen',
      providerId: 'claude',
      title: 'New chat',
      sessionId: undefined as string | undefined,
      initialQueue: undefined as Array<{ text: string }> | undefined,
      lastInteractedAt: null,
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-reopen', entry]]),
  } as never);
  const live = {
    sessionState: remote<SessionState>({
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
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    startSession: vi.fn(async () => ok({ sessionId: 'provider-sess-42' })),
    loadHistory: vi.fn(async () => ok(availableHistory([previous]))),
    sendPrompt: vi.fn(async () => ok({ queued: false })),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValue(live as unknown as AcpLiveSession);

  let firstStore: AcpChatStore | undefined;
  let queuedStore: AcpChatStore | undefined;
  let reopenedStore: AcpChatStore | undefined;
  try {
    // Unstarted conversation with initialQueue must not assume empty history.
    runInAction(() => {
      entry.data.initialQueue = [{ text: 'First queued prompt' }];
    });
    queuedStore = new AcpChatStore('conv-reopen', 'project-reopen', 'task-reopen');
    expect(queuedStore.historyKnown).toBe(false);
    queuedStore.dispose();

    // Brand-new conversation without initialQueue starts empty, then records sessionId on start.
    runInAction(() => {
      entry.data.initialQueue = undefined;
    });
    firstStore = new AcpChatStore('conv-reopen', 'project-reopen', 'task-reopen');
    expect(firstStore.historyKnown).toBe(true);
    firstStore.bootstrap();
    await vi.waitFor(() => expect(firstStore!.historyLoading).toBe(false));
    expect(entry.data.sessionId).toBe('provider-sess-42');
    firstStore.dispose();

    // Reopening after grace disposal sees sessionId and waits for history instead of flashing empty.
    reopenedStore = new AcpChatStore('conv-reopen', 'project-reopen', 'task-reopen');
    expect(reopenedStore.historyKnown).toBe(false);
    expect(reopenedStore.isEmpty).toBe(false);
  } finally {
    firstStore?.dispose();
    queuedStore?.dispose();
    reopenedStore?.dispose();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});

it('renders cached turns immediately while session startup is pending and reconciles on loadHistory', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({});
  fixture.context = context;
  fixture.getCachedHistory.mockResolvedValueOnce({
    turns: [previous],
    nextCursor: null,
    sessionId: 'sess-cached',
    updatedAt: Date.now(),
  });

  const startGate = deferred<ReturnType<typeof ok<{ sessionId: string }>>>();
  const entry = observable({
    data: {
      id: 'conv-cached',
      taskId: 'task-cached',
      title: 'Cached',
      providerId: 'claude',
      sessionId: 'sess-cached' as string | null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastInteractedAt: null,
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-cached', entry]]),
  } as never);
  const live = {
    sessionState: remote<SessionState>({
      lifecycle: 'replaying',
      activeTurnId: null,
      transcript: null,
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    startSession: vi.fn(() => startGate.promise),
    loadHistory: vi.fn(async () => ok(availableHistory([previous, current], 2))),
    sendPrompt: vi.fn(async () => ok({ queued: false })),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValue(live as unknown as AcpLiveSession);

  let store: AcpChatStore | undefined;
  try {
    store = new AcpChatStore('conv-cached', 'project-cached', 'task-cached');
    expect(store.historyKnown).toBe(false);
    expect(store.isEmpty).toBe(false);

    store.bootstrap();

    // Cached turns render while startSession is still blocked.
    await vi.waitFor(() => expect(store!.messageCount).toBe(1));
    expect(store.historyKnown).toBe(true);
    expect(store.isEmpty).toBe(false);
    expect(store.chatState.transcript.isCached).toBe(true);
    expect(store.chatState.transcript.state.displayTurns.map((t) => t.id)).toEqual(['previous']);

    // Completing startup + authoritative loadHistory replaces cached turns atomically.
    live.sessionState.set({
      ...live.sessionState.current(),
      lifecycle: 'ready',
      transcript: transcriptSnapshot(null, 2, 1),
    });
    startGate.resolve(ok({ sessionId: 'sess-cached' }));
    await vi.waitFor(() => expect(store!.historyLoading).toBe(false));
    expect(store.chatState.transcript.isCached).toBe(false);
    expect(store.chatState.transcript.state.displayTurns.map((t) => t.id)).toEqual([
      'previous',
      'current',
    ]);
    expect(store.messageCount).toBe(2);
  } finally {
    fixture.getCachedHistory.mockResolvedValue(null);
    store?.dispose();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});

it('defers startSession on cached suspended chats until prompt submit, then reconciles history', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({});
  fixture.context = context;
  fixture.getCachedHistory.mockResolvedValueOnce({
    turns: [previous],
    nextCursor: null,
    sessionId: 'sess-lazy',
    updatedAt: Date.now(),
  });

  const entry = observable({
    data: {
      id: 'conv-lazy',
      taskId: 'task-lazy',
      title: 'Lazy',
      providerId: 'claude',
      sessionId: 'sess-lazy' as string | null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastInteractedAt: null,
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-lazy', entry]]),
  } as never);
  const live = {
    sessionState: remote<SessionState>({
      lifecycle: 'closed',
      suspended: true,
      activeTurnId: null,
      transcript: null,
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    startSession: vi.fn(async () => ok({ sessionId: 'sess-lazy' })),
    loadHistory: vi.fn(async () => ok(availableHistory([previous, current], 2))),
    sendPrompt: vi.fn(async () => {
      // Simulate runtime waking during sendPrompt and publishing live transcript snapshot.
      live.sessionState.set({
        ...live.sessionState.current(),
        lifecycle: 'ready',
        suspended: undefined,
        transcript: transcriptSnapshot(null, 2, 1),
      });
      return ok({ queued: false });
    }),
    exportTranscript: vi.fn(async () => ok('{}')),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValue(live as unknown as AcpLiveSession);

  let store: AcpChatStore | undefined;
  try {
    store = new AcpChatStore('conv-lazy', 'project-lazy', 'task-lazy');
    store.bootstrap();

    await vi.waitFor(() => expect(store!.historyLoading).toBe(false));
    expect(live.startSession).not.toHaveBeenCalled();
    expect(live.loadHistory).not.toHaveBeenCalled();
    expect(store.historyKnown).toBe(true);
    expect(store.isEmpty).toBe(false);
    expect(store.affordances.canSubmit).toBe(true);
    expect(store.chatState.transcript.isCached).toBe(true);
    expect(store.chatState.transcript.state.displayTurns.map((t) => t.id)).toEqual(['previous']);

    // Submitting a prompt wakes via sendPrompt and reconciles cached turns with authoritative history.
    store.submitPrompt('Follow up');
    await vi.waitFor(() => expect(live.sendPrompt).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(store!.chatState.transcript.isCached).toBe(false));
    expect(store.chatState.transcript.state.displayTurns.map((t) => t.id)).toEqual([
      'previous',
      'current',
    ]);
  } finally {
    fixture.getCachedHistory.mockResolvedValue(null);
    store?.dispose();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});

it('wakes a suspended lazy chat on demand for export and surfaces auth_required on failed submit', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({});
  fixture.context = context;
  fixture.getCachedHistory.mockResolvedValueOnce({
    turns: [previous],
    nextCursor: null,
    sessionId: 'sess-lazy-err',
    updatedAt: Date.now(),
  });

  const entry = observable({
    data: {
      id: 'conv-lazy-err',
      taskId: 'task-lazy-err',
      title: 'Lazy Err',
      providerId: 'claude',
      sessionId: 'sess-lazy-err' as string | null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastInteractedAt: null,
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-lazy-err', entry]]),
  } as never);
  const live = {
    sessionState: remote<SessionState>({
      lifecycle: 'closed',
      suspended: true,
      activeTurnId: null,
      transcript: null,
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    startSession: vi.fn(async () => ({
      success: false as const,
      error: { type: 'invalid_state' as const, message: 'export wake stopped' },
    })),
    loadHistory: vi.fn(async () => ok(availableHistory([previous]))),
    sendPrompt: vi.fn(async () => ({
      success: false as const,
      error: {
        type: 'auth_required' as const,
        cause: { name: 'AuthError', message: 'Sign in required' },
      },
    })),
    exportTranscript: vi.fn(async () => ok('{}')),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValue(live as unknown as AcpLiveSession);

  let store: AcpChatStore | undefined;
  try {
    store = new AcpChatStore('conv-lazy-err', 'project-lazy-err', 'task-lazy-err');
    store.bootstrap();
    await vi.waitFor(() => expect(store!.historyLoading).toBe(false));
    expect(live.startSession).not.toHaveBeenCalled();

    // Export wakes the suspended session on demand.
    store.exportTranscript('parsed');
    await vi.waitFor(() => expect(live.startSession).toHaveBeenCalledOnce());
    expect(live.exportTranscript).not.toHaveBeenCalled();

    // Failed wake on submit surfaces auth_required and restores the unsent prompt.
    store.submitPrompt('Needs auth');
    await vi.waitFor(() => expect(store!.loadError?.kind).toBe('auth_required'));
    expect(store.draftText).toBe('Needs auth');
  } finally {
    fixture.getCachedHistory.mockResolvedValue(null);
    store?.dispose();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});

it('reuses a parked ChatState across store disposal and consumes prefetched cached history without duplicate IPC', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({});
  fixture.context = context;
  const cache = new AcpChatStateCache({ maxEntries: 4, ttlMs: 60_000 });

  const entry = observable({
    data: {
      id: 'conv-lru',
      taskId: 'task-lru',
      title: 'LRU Chat',
      providerId: 'claude',
      sessionId: 'sess-lru' as string | null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastInteractedAt: null,
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-lru', entry]]),
  } as never);
  const makeSuspendedLive = () => ({
    sessionState: remote<SessionState>({
      lifecycle: 'closed',
      suspended: true,
      activeTurnId: null,
      transcript: null,
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    startSession: vi.fn(async () => ok({ sessionId: 'sess-lru' })),
    loadHistory: vi.fn(async () => ok(availableHistory([previous]))),
    sendPrompt: vi.fn(async () => ok({ queued: false })),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  });
  const live1 = makeSuspendedLive();
  const live2 = makeSuspendedLive();
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValueOnce(live1 as unknown as AcpLiveSession)
    .mockResolvedValueOnce(live2 as unknown as AcpLiveSession);

  let store1: AcpChatStore | undefined;
  let store2: AcpChatStore | undefined;
  try {
    // 1. Prefetch before store1 is constructed; bootstrap consumes it without a second IPC.
    fixture.getCachedHistory.mockClear();
    fixture.getCachedHistory.mockResolvedValueOnce({
      turns: [previous],
      nextCursor: null,
      sessionId: 'sess-lru',
      updatedAt: Date.now(),
    });
    prefetchAcpCachedHistory('conv-lru');
    await vi.waitFor(() => expect(fixture.getCachedHistory).toHaveBeenCalledTimes(1));

    store1 = new AcpChatStore('conv-lru', 'project-lru', 'task-lru', undefined, {
      chatStateCache: cache,
    });
    // Resolved hover/pointerdown prefetch seeds synchronously on frame 0 before bootstrap().
    expect(store1.historyKnown).toBe(true);
    expect(store1.messageCount).toBe(1);
    store1.bootstrap();
    await vi.waitFor(() => expect(store1!.historyLoading).toBe(false));
    expect(fixture.getCachedHistory).toHaveBeenCalledTimes(1);
    expect(live1.startSession).not.toHaveBeenCalled();

    // 2. Disposing store1 tears down live Wire session but parks ChatState in the LRU cache.
    const originalChatState = store1.chatState;
    store1.dispose();
    store1 = undefined;
    expect(live1.dispose).toHaveBeenCalledOnce();
    expect(cache.has('conv-lru')).toBe(true);

    // 3. Reopening takes the warm ChatState immediately on frame 0 and skips getCachedHistory + startSession.
    store2 = new AcpChatStore('conv-lru', 'project-lru', 'task-lru', undefined, {
      chatStateCache: cache,
    });
    expect(store2.chatState).toBe(originalChatState);
    expect(store2.historyKnown).toBe(true);
    expect(store2.messageCount).toBe(1);

    store2.bootstrap();
    await vi.waitFor(() => expect(store2!.historyLoading).toBe(false));
    expect(fixture.getCachedHistory).toHaveBeenCalledTimes(1);
    expect(live2.startSession).not.toHaveBeenCalled();
    expect(live2.loadHistory).not.toHaveBeenCalled();
  } finally {
    clearPrefetchedAcpHistory();
    fixture.getCachedHistory.mockResolvedValue(null);
    store1?.dispose();
    store2?.dispose();
    cache.clear();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});

it('shows empty composer immediately without startSession for verified-empty or unstarted suspended sessions and remembers known-empty across switches', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({});
  fixture.context = context;
  const cache = new AcpChatStateCache({ maxEntries: 4, ttlMs: 60_000 });

  const entry = observable({
    data: {
      id: 'conv-unstarted',
      taskId: 'task-unstarted',
      title: 'Empty Claude Chat',
      providerId: 'claude',
      sessionId: 'dead-claude-session-id' as string | null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastInteractedAt: null,
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-unstarted', entry]]),
  } as never);
  const makeUnstartedSuspendedLive = () => ({
    sessionState: remote<SessionState>({
      lifecycle: 'closed',
      suspended: true,
      activeTurnId: null,
      transcript: null,
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    unstarted: true,
    hasProviderSession: true,
    hasPendingInitialQueue: false,
    startSession: vi.fn(async () => ok({ sessionId: 'replacement-id' })),
    loadHistory: vi.fn(async () => ok(availableHistory([]))),
    sendPrompt: vi.fn(async () => ok({ queued: false })),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  });
  const live1 = makeUnstartedSuspendedLive();
  const live2 = makeUnstartedSuspendedLive();
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValueOnce(live1 as unknown as AcpLiveSession)
    .mockResolvedValueOnce(live2 as unknown as AcpLiveSession);

  let store1: AcpChatStore | undefined;
  let store2: AcpChatStore | undefined;
  try {
    // 1. Even on SQLite cache miss, attach reporting unstarted: true defers startSession cleanly.
    fixture.getCachedHistory.mockResolvedValueOnce(null);
    store1 = new AcpChatStore('conv-unstarted', 'project-u', 'task-unstarted', undefined, {
      chatStateCache: cache,
    });
    store1.bootstrap();
    await vi.waitFor(() => expect(store1!.historyLoading).toBe(false));
    expect(store1.historyKnown).toBe(true);
    expect(store1.isEmpty).toBe(true);
    expect(live1.startSession).not.toHaveBeenCalled();
    expect(live1.loadHistory).not.toHaveBeenCalled();

    // 2. Disposing records knownEmpty in the cache (without taking a ChatState LRU slot).
    store1.dispose();
    store1 = undefined;
    expect(cache.size).toBe(0);
    expect(cache.isKnownEmpty('conv-unstarted', 'dead-claude-session-id')).toBe(true);

    // 3. Reopening knows the chat is empty synchronously on frame 0 and skips startSession.
    store2 = new AcpChatStore('conv-unstarted', 'project-u', 'task-unstarted', undefined, {
      chatStateCache: cache,
    });
    expect(store2.historyKnown).toBe(true);
    expect(store2.isEmpty).toBe(true);
    store2.bootstrap();
    await vi.waitFor(() => expect(store2!.historyLoading).toBe(false));
    expect(live2.startSession).not.toHaveBeenCalled();
  } finally {
    fixture.getCachedHistory.mockResolvedValue(null);
    store1?.dispose();
    store2?.dispose();
    cache.clear();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});

it('loads suspended finalHistory directly without calling startSession', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({});
  fixture.context = context;
  fixture.getCachedHistory.mockResolvedValueOnce(null);

  const entry = observable({
    data: {
      id: 'conv-suspended-final',
      taskId: 'task-sf',
      title: 'Suspended Final History',
      providerId: 'claude',
      sessionId: 'sess-sf' as string | null,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastInteractedAt: null,
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-suspended-final', entry]]),
  } as never);
  const live = {
    sessionState: remote<SessionState>({
      lifecycle: 'closed',
      suspended: true,
      activeTurnId: null,
      transcript: transcriptSnapshot(null, 0, previous.seq),
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    unstarted: false,
    hasProviderSession: true,
    hasPendingInitialQueue: false,
    startSession: vi.fn(async () => ok({ sessionId: 'sess-sf' })),
    loadHistory: vi.fn(async () => ok(availableHistory([previous]))),
    sendPrompt: vi.fn(async () => ok({ queued: false })),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValue(live as unknown as AcpLiveSession);

  let store: AcpChatStore | undefined;
  try {
    store = new AcpChatStore('conv-suspended-final', 'project-sf', 'task-sf');
    store.bootstrap();
    await vi.waitFor(() => expect(store!.historyLoading).toBe(false));
    expect(live.startSession).not.toHaveBeenCalled();
    expect(live.loadHistory).toHaveBeenCalledOnce();
    expect(store.chatState.transcript.state.committedTurns).toEqual([previous]);
  } finally {
    fixture.getCachedHistory.mockResolvedValue(null);
    store?.dispose();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});

it('paints stale cached turns immediately and still wakes to fetch newer completed replies', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  const cachedUpdatedAt = Date.parse('2026-04-01T10:00:00.000Z');
  fixture.getCachedHistory.mockResolvedValue({
    turns: [previous],
    nextCursor: null,
    sessionId: 'sess-stale-bg',
    updatedAt: cachedUpdatedAt,
    stale: true,
  });
  const entry = observable({
    data: {
      id: 'conv-stale-bg',
      taskId: 'task-stale-bg',
      title: 'Background completed chat',
      providerId: 'claude',
      sessionId: 'sess-stale-bg',
      isMain: true,
      displayOrder: 0,
      createdAt: '2026-04-01T09:00:00.000Z',
      updatedAt: '2026-04-01T10:05:00.000Z',
      lastInteractedAt: '2026-04-01T10:05:00.000Z',
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-stale-bg', entry]]),
  } as never);
  const completedHistory = deferred<HistoryPage>();
  const live = {
    sessionState: remote<SessionState>({
      lifecycle: 'closed',
      suspended: true,
      activeTurnId: null,
      transcript: null,
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    unstarted: false,
    hasProviderSession: true,
    hasPendingInitialQueue: false,
    startSession: vi.fn(async () => ok({ sessionId: 'sess-stale-bg' })),
    loadHistory: vi.fn(async () => ok(await completedHistory.promise)),
    sendPrompt: vi.fn(async () => ok({ queued: false })),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValue(live as unknown as AcpLiveSession);

  let store: AcpChatStore | undefined;
  try {
    store = new AcpChatStore('conv-stale-bg', 'project-stale-bg', 'task-stale-bg');
    store.bootstrap();
    // Cached turn paints immediately while wake + authoritative loadHistory runs.
    await vi.waitFor(() =>
      expect(store!.chatState.transcript.state.displayTurns).toEqual([previous])
    );
    await vi.waitFor(() => expect(live.startSession).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledOnce());

    completedHistory.resolve(availableHistory([previous, current]));
    await vi.waitFor(() => expect(store!.historyLoading).toBe(false));
    expect(store.chatState.transcript.state.committedTurns).toEqual([previous, current]);
  } finally {
    fixture.getCachedHistory.mockResolvedValue(null);
    store?.dispose();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});

it('preserves stale refresh requirement across close and reopen before refresh completes or after parked activity', async () => {
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  const cache = new AcpChatStateCache({ maxEntries: 4, ttlMs: 60_000 });
  const cachedUpdatedAt = Date.parse('2026-04-01T10:00:00.000Z');
  fixture.getCachedHistory.mockResolvedValue({
    turns: [previous],
    nextCursor: null,
    sessionId: 'sess-reopen-stale',
    updatedAt: cachedUpdatedAt,
    stale: true,
  });
  const entry = observable({
    data: {
      id: 'conv-reopen-stale',
      taskId: 'task-reopen-stale',
      title: 'Stale reopen chat',
      providerId: 'claude',
      sessionId: 'sess-reopen-stale',
      isMain: true,
      displayOrder: 0,
      createdAt: '2026-04-01T09:00:00.000Z',
      updatedAt: '2026-04-01T10:05:00.000Z',
      lastInteractedAt: '2026-04-01T10:05:00.000Z',
      isInitialConversation: false,
      type: 'acp' as const,
    },
  });
  const registrySpy = vi.spyOn(conversationRegistry, 'get').mockReturnValue({
    conversations: new Map([['conv-reopen-stale', entry]]),
  } as never);

  const makeSuspendedLive = (loadHistoryImpl: () => Promise<Result<HistoryPage, never>>) => ({
    sessionState: remote<SessionState>({
      lifecycle: 'closed',
      suspended: true,
      activeTurnId: null,
      transcript: null,
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: false,
      canSubmit: true,
      canCancel: false,
    }),
    plan: remote(null),
    config: remote({ availableCommands: [], options: [] }),
    usage: remote(null),
    terminals: remote([]),
    mcpServers: remote([]),
    unstarted: false,
    hasProviderSession: true,
    hasPendingInitialQueue: false,
    startSession: vi.fn(async () => ok({ sessionId: 'sess-reopen-stale' })),
    loadHistory: vi.fn(loadHistoryImpl),
    sendPrompt: vi.fn(async () => ok({ queued: false })),
    usable: true,
    revalidate: vi.fn(async () => {}),
    dispose: vi.fn(),
  });

  const neverFinishes = deferred<HistoryPage>();
  const live1 = makeSuspendedLive(async () => ok(await neverFinishes.promise));
  const live2 = makeSuspendedLive(async () => ok(availableHistory([previous, current])));
  const live3 = makeSuspendedLive(async () => ok(availableHistory([previous, current])));
  const create = vi
    .spyOn(AcpLiveSession, 'create')
    .mockResolvedValueOnce(live1 as unknown as AcpLiveSession)
    .mockResolvedValueOnce(live2 as unknown as AcpLiveSession)
    .mockResolvedValueOnce(live3 as unknown as AcpLiveSession);

  let store1: AcpChatStore | undefined;
  let store2: AcpChatStore | undefined;
  let store3: AcpChatStore | undefined;
  try {
    // 1. Open with stale cached turns, then close BEFORE loadHistory finishes.
    store1 = new AcpChatStore('conv-reopen-stale', 'project-rs', 'task-reopen-stale', undefined, {
      chatStateCache: cache,
    });
    store1.bootstrap();
    await vi.waitFor(() =>
      expect(store1!.chatState.transcript.state.displayTurns).toEqual([previous])
    );
    await vi.waitFor(() => expect(live1.loadHistory).toHaveBeenCalledOnce());
    store1.dispose();
    store1 = undefined;
    // Unrefreshed stale ChatState must NOT be parked as fresh.
    expect(cache.has('conv-reopen-stale')).toBe(false);

    // 2. Reopen: still paints cached turns and still refreshes authoritative history.
    store2 = new AcpChatStore('conv-reopen-stale', 'project-rs', 'task-reopen-stale', undefined, {
      chatStateCache: cache,
    });
    store2.bootstrap();
    await vi.waitFor(() => expect(store2!.historyLoading).toBe(false));
    expect(live2.startSession).toHaveBeenCalledOnce();
    expect(live2.loadHistory).toHaveBeenCalledOnce();
    expect(store2.chatState.transcript.state.committedTurns).toEqual([previous, current]);

    // 3. Close cleanly now that history is fresh -> parked in LRU cache.
    store2.dispose();
    store2 = undefined;
    expect(cache.has('conv-reopen-stale')).toBe(true);

    // 4. Advance lastInteractedAt while parked -> reopen paints immediately AND forces refresh.
    entry.data.lastInteractedAt = new Date(Date.now() + 60_000).toISOString();
    store3 = new AcpChatStore('conv-reopen-stale', 'project-rs', 'task-reopen-stale', undefined, {
      chatStateCache: cache,
    });
    expect(store3.chatState.transcript.state.displayTurns).toEqual([previous, current]);
    store3.bootstrap();
    await vi.waitFor(() => expect(store3!.historyLoading).toBe(false));
    expect(live3.startSession).toHaveBeenCalledOnce();
    expect(live3.loadHistory).toHaveBeenCalledOnce();
  } finally {
    fixture.getCachedHistory.mockResolvedValue(null);
    store1?.dispose();
    store2?.dispose();
    store3?.dispose();
    cache.clear();
    context.dispose();
    create.mockRestore();
    registrySpy.mockRestore();
  }
});
