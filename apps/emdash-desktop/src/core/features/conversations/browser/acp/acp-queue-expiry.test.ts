import { formatHostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { sessionStateSchema } from '@emdash/core/runtimes/acp/api/client';
import { runInAction } from 'mobx';
import { expect, it, vi } from 'vitest';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type { AcpDraftState } from '@core/features/conversations/contributions/mementos';
import { AcpChatResourceManager } from './acp-chat-resource-manager';
import type { AcpLiveSession } from './acp-live-session';

const clients = vi.hoisted(() => ({ conversations: vi.fn(), mementos: vi.fn() }));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: clients.conversations,
}));
vi.mock('@core/primitives/mementos/browser', () => ({ getMementoClient: clients.mementos }));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => {
  const host = { state: { kind: 'ready', hostGeneration: 1 }, liveAction: { kind: 'enabled' } };
  return { getProjectHostAccess: () => host };
});
vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({}),
}));
vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({
  FrontendPty: class {
    dispose = vi.fn();
  },
}));
vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => ({}),
}));
vi.mock('@core/features/conversations/api/browser/chat/chat-ui-runtime', () => ({
  getChatUiRuntime: () => ({ createChatState: () => ({ dispose: vi.fn() }) }),
}));
vi.mock('@emdash/ui/react/primitives', () => ({ toast: { info: vi.fn(), error: vi.fn() } }));

it('recovers the unanswered active prompt ahead of the queued tail at final tab expiry', async () => {
  const image = { id: 'png', name: 'a.png', mimeType: 'image/png' };
  const prompt = { createdAt: 1, updatedAt: 1 };
  const a = { ...prompt, id: 'a', text: 'A', attachments: [{ type: 'attachment', ...image }] };
  const b = { ...prompt, id: 'b', text: 'B' };
  const working = sessionStateSchema.parse({
    activeTurnId: 'prior',
    transcript: null,
    queuedPrompts: [a, b],
    lifecycle: 'working',
    pendingPermissions: [],
    lastStopReason: null,
    lastTurnErrored: false,
    agentTurnActive: false,
    backgroundAgentCount: 0,
    isGenerating: true,
    canSubmit: true,
    canCancel: true,
  });
  const current = vi.fn(() => working);
  const suspended = sessionStateSchema.parse({
    ...working,
    lifecycle: 'closed',
    suspended: true,
    activeTurnId: null,
    transcript: null,
    isGenerating: false,
    canCancel: false,
    queuedPrompts: [],
    returnedPrompts: [a, b],
  });
  const remove = vi.fn(async () => ({ success: true }));
  clients.conversations.mockResolvedValue({
    acp: {
      session: { state: () => ({ snapshot: async () => ({ data: suspended }) }) },
      deleteQueuedPrompt: remove,
    },
  });
  let saved: AcpDraftState = { version: '1', text: 'D', attachments: [] };
  const draft = {
    ready: Promise.resolve(),
    value: saved,
    hasStoredValue: true,
    autoPersist: vi.fn(),
    update: (value: AcpDraftState) => {
      saved = value;
    },
    dispose: vi.fn(),
  };
  const snapshot = async () => ({ data: { data: JSON.stringify(saved) } });
  const space = { isHydrated: true, ready: draft.ready, handle: () => draft, release: vi.fn() };
  clients.mementos.mockReturnValue({
    subject: () => space,
    createPersistentHandle: () => draft,
    wire: { memento: { state: () => ({ snapshot }) } },
  });
  const manager = conversationRegistry.acquire('t', 'p', () => formatHostRef(LOCAL_HOST_REF), [
    {
      id: 'c',
      projectId: 'p',
      taskId: 't',
      title: 'test',
      providerId: 'codex',
      type: 'acp',
      lastInteractedAt: null,
      isInitialConversation: false,
    },
  ]);
  const chats = new AcpChatResourceManager('p', 't');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const store = chats.acquire('c');
    // Drive the public session snapshot without attaching a provider.
    runInAction(() => {
      store.session = {
        usable: true,
        sessionState: { current },
        config: { current: () => ({}) },
        dispose: vi.fn(),
      } as unknown as AcpLiveSession;
    });
    chats.release('c');
    await vi.advanceTimersByTimeAsync(4_800);
    const message = {
      kind: 'message',
      id: 'message',
      seq: 0,
      role: 'user',
      promptId: a.id,
      text: a.text,
      attachments: [image],
    };
    const activeTurn = { id: 'turn', seq: 1, initiator: 'user', items: [message] };
    current.mockReturnValue(
      sessionStateSchema.parse({
        ...working,
        activeTurnId: 'turn',
        queuedPrompts: [b],
        transcript: {
          generation: 'g',
          historyRevision: 1,
          lastCommittedTurnSeq: 0,
          activeTurn,
        },
      })
    );
    expect(manager.pendingAcpReturns.size).toBe(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(chats.get('c')).toBeUndefined();
    const handoff = manager.pendingAcpReturns.get('c');
    if (!handoff?.suspend) throw new Error('Expected an installed expiry handoff');
    handoff.suspend(manager, 'c');
    await handoff.pending;
    expect(saved).toEqual({ version: '1', text: 'D\n\nA\n\nB', attachments: [image] });
    expect(remove.mock.calls).toEqual([
      [{ conversationId: 'c', id: a.id }],
      [{ conversationId: 'c', id: b.id }],
    ]);
    expect(manager.pendingAcpReturns.size).toBe(0);
  } finally {
    vi.useRealTimers();
    chats.dispose();
    conversationRegistry.release('t');
  }
});

it('recovers an unanswered active prompt when the queued list is already empty', async () => {
  const image = { id: 'png', name: 'a.png', mimeType: 'image/png' };
  const a = {
    createdAt: 1,
    updatedAt: 1,
    id: 'a',
    text: 'A',
    attachments: [{ type: 'attachment' as const, ...image }],
  };
  const working = sessionStateSchema.parse({
    activeTurnId: 'prior',
    transcript: null,
    queuedPrompts: [],
    lifecycle: 'working',
    pendingPermissions: [],
    lastStopReason: null,
    lastTurnErrored: false,
    agentTurnActive: false,
    backgroundAgentCount: 0,
    isGenerating: true,
    canSubmit: true,
    canCancel: true,
  });
  const current = vi.fn(() => working);
  const suspended = sessionStateSchema.parse({
    ...working,
    lifecycle: 'closed',
    suspended: true,
    activeTurnId: null,
    isGenerating: false,
    canCancel: false,
    returnedPrompts: [a],
  });
  const remove = vi.fn(async () => ({ success: true }));
  clients.conversations.mockResolvedValue({
    acp: {
      session: { state: () => ({ snapshot: async () => ({ data: suspended }) }) },
      deleteQueuedPrompt: remove,
    },
  });
  let saved: AcpDraftState = { version: '1', text: 'D', attachments: [] };
  const draft = {
    ready: Promise.resolve(),
    value: saved,
    hasStoredValue: true,
    autoPersist: vi.fn(),
    update: (value: AcpDraftState) => {
      saved = value;
    },
    dispose: vi.fn(),
  };
  const snapshot = async () => ({ data: { data: JSON.stringify(saved) } });
  clients.mementos.mockReturnValue({
    subject: () => ({
      isHydrated: true,
      ready: draft.ready,
      handle: () => draft,
      release: vi.fn(),
    }),
    createPersistentHandle: () => draft,
    wire: { memento: { state: () => ({ snapshot }) } },
  });
  const manager = conversationRegistry.acquire('t', 'p', () => formatHostRef(LOCAL_HOST_REF), [
    {
      id: 'c',
      projectId: 'p',
      taskId: 't',
      title: 'test',
      providerId: 'codex',
      type: 'acp',
      lastInteractedAt: null,
      isInitialConversation: false,
    },
  ]);
  const chats = new AcpChatResourceManager('p', 't');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const store = chats.acquire('c');
    runInAction(() => {
      store.session = {
        usable: true,
        sessionState: { current },
        config: { current: () => ({}) },
        dispose: vi.fn(),
      } as unknown as AcpLiveSession;
    });
    chats.release('c');
    await vi.advanceTimersByTimeAsync(4_800);
    current.mockReturnValue(
      sessionStateSchema.parse({
        ...working,
        activeTurnId: 'turn',
        transcript: {
          generation: 'g',
          historyRevision: 1,
          lastCommittedTurnSeq: 0,
          activeTurn: {
            id: 'turn',
            seq: 1,
            initiator: 'user',
            items: [
              {
                kind: 'message',
                id: 'message',
                seq: 0,
                role: 'user',
                promptId: a.id,
                text: a.text,
                attachments: [image],
              },
            ],
          },
        },
      })
    );
    await vi.advanceTimersByTimeAsync(200);
    const handoff = manager.pendingAcpReturns.get('c');
    if (!handoff?.suspend) throw new Error('Expected an installed expiry handoff');
    handoff.suspend(manager, 'c');
    await handoff.pending;
    expect(saved).toEqual({ version: '1', text: 'D\n\nA', attachments: [image] });
    expect(remove).toHaveBeenCalledWith({ conversationId: 'c', id: a.id });
  } finally {
    vi.useRealTimers();
    chats.dispose();
    conversationRegistry.release('t');
  }
});
