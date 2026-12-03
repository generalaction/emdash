// Exhaustive over the conversation's project host (local, two SSH connections): when an ACP
// conversation fails to start because the agent needs a sign-in, the chat store refreshes
// the agent's auth status once, on the host the conversation runs on.
//
// Guards 2a4f872a9c, store half: the auth status was always refreshed on the local machine,
// so signing in to an agent on a remote host never cleared the conversation's auth error.
// Its chat panel and sign-in modal half (passing the host along) is not tested here.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { hostRefFromConnectionId } from '@core/features/agents/api/browser/client';
import { installChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { AcpChatStore } from '@core/features/conversations/browser/acp/acp-chat-store';
import {
  AcpLiveSession,
  AcpStartError,
} from '@core/features/conversations/browser/acp/acp-live-session';

const state = vi.hoisted(() => ({
  connectionId: undefined as string | undefined,
  refreshAuthStatus: vi.fn(async (_input: unknown) => ({ success: true, data: undefined })),
}));

vi.mock('@core/features/agents/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAgentsClient: async () => ({ refreshAuthStatus: state.refreshAuthStatus }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getProjectSshConnectionId: () => state.connectionId,
}));
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: {
    get: () => ({
      conversations: new Map([['conversation-1', { data: { providerId: 'claude' } }]]),
    }),
  },
}));
vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => ({}),
}));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({ attachments: {} }),
}));
vi.mock('@core/primitives/mementos/browser', () => ({
  getMementoClient: () => ({
    reportError: vi.fn(),
    subject: () => ({
      ready: Promise.resolve(),
      release: vi.fn(async () => {}),
      handle: () => ({
        value: { version: '1', text: '', attachments: [] },
        autoPersist: vi.fn(() => vi.fn()),
      }),
    }),
  }),
}));

beforeAll(() => {
  installChatUiRuntime({
    createChatContext: () => ({}) as never,
    createChatState: () =>
      ({
        session: { state: { pendingPrompt: null }, setPendingPrompt: vi.fn() },
        transcript: {
          state: { committedTurns: [], displayTurns: [], activeTurnSnapshot: null },
          history: { replace: vi.fn() },
          needsHistory: false,
          applyPage: () => true,
        },
        scroll: { set: vi.fn() },
        dispose: vi.fn(),
      }) as never,
    createChatView: vi.fn() as never,
    connectSession: vi.fn(() => () => {}) as never,
    pinTopMode: vi.fn(() => ({ kind: 'pin-top', itemId: 'optimistic' })) as never,
    DEFAULT_CONFIG: {} as never,
  });
});

describe('ACP auth refresh host (exhaustive over the project host)', () => {
  it.each([undefined, 'ssh-a', 'ssh-b'])('connection %s', async (connectionId) => {
    state.connectionId = connectionId;
    state.refreshAuthStatus.mockClear();
    const create = vi
      .spyOn(AcpLiveSession, 'create')
      .mockRejectedValueOnce(new AcpStartError({ type: 'auth_required' }));
    const store = new AcpChatStore('conversation-1', 'project-1', 'task-1');
    try {
      store.bootstrap();
      await vi.waitFor(() => expect(store.loadError?.kind).toBe('auth_required'));
      await vi.waitFor(() => expect(state.refreshAuthStatus).toHaveBeenCalledTimes(1));
      expect(state.refreshAuthStatus).toHaveBeenCalledWith({
        host: hostRefFromConnectionId(connectionId),
        providerId: 'claude',
      });
    } finally {
      store.dispose();
      create.mockRestore();
    }
  });
});
