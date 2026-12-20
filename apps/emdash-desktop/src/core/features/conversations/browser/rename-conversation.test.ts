import { formatHostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { WireError } from '@emdash/wire/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import type { ConversationType } from '@core/primitives/conversations/api';
import type { AcpChatStore } from './acp/acp-chat-store';
import { AcpChatTabResource } from './acp/acp-chat-tab-resource';
import { ConversationTabResource } from './conversation-tab-resource';

const renameConversation = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast: { error: toastError },
}));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({ renameConversation }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectHostAccess: () => undefined,
}));
vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({ onOpenExternal: vi.fn(), onOpenFile: vi.fn() }),
}));
vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({
  FrontendPty: class {
    connect = vi.fn();
    dispose = vi.fn();
  },
}));

afterEach(() => {
  conversationRegistry.release('task-1');
  vi.clearAllMocks();
});

describe('conversation rename failures', () => {
  it('tells the user why a conversation tab rename was rolled back', async () => {
    const message = 'The workspace host is offline. Reconnect the machine to edit conversations.';
    renameConversation.mockRejectedValue(new WireError('HANDLER_ERROR', message));
    const conversation = acquireConversation('pty');
    const resource = new ConversationTabResource(conversation, 'task-1', tabHandle());
    try {
      resource.rename('New title');
      expect(conversation.data.title).toBe('New title');

      await vi.waitFor(() =>
        expect(toastError).toHaveBeenCalledWith('Failed to rename conversation', {
          description: message,
        })
      );
      expect(conversation.data.title).toBe('Old title');
    } finally {
      resource.dispose();
    }
  });

  it('tells the user why an ACP chat tab rename was rolled back', async () => {
    const message = 'Rename was rejected by the host: gone';
    renameConversation.mockRejectedValue(new WireError('HANDLER_ERROR', message));
    const conversation = acquireConversation('acp');
    const store = { projectId: 'project-1', taskId: 'task-1', conversationId: 'conversation-1' };
    const resource = new AcpChatTabResource(store as AcpChatStore, tabHandle());
    try {
      resource.rename('New title');
      await vi.waitFor(() =>
        expect(renameConversation).toHaveBeenCalledWith({
          conversationId: 'conversation-1',
          name: 'New title',
        })
      );
      expect(conversation.data.title).toBe('Old title');

      await vi.waitFor(() =>
        expect(toastError).toHaveBeenCalledWith('Failed to rename conversation', {
          description: message,
        })
      );
      expect(conversation.data.title).toBe('Old title');
    } finally {
      resource.dispose();
    }
  });
});

function acquireConversation(type: ConversationType) {
  const manager = conversationRegistry.acquire(
    'task-1',
    'project-1',
    () => formatHostRef(LOCAL_HOST_REF),
    [
      {
        id: 'conversation-1',
        projectId: 'project-1',
        taskId: 'task-1',
        providerId: 'codex',
        title: 'Old title',
        type,
        lastInteractedAt: null,
        isInitialConversation: false,
      },
    ]
  );
  const conversation = manager.conversations.get('conversation-1');
  if (!conversation) throw new Error('Missing conversation fixture');
  return conversation;
}

function tabHandle() {
  return { close: vi.fn() } as never;
}
