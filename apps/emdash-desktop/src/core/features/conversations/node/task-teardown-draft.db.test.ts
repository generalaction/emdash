import { createTestWire } from '@emdash/wire/testing';
import { expect, it, vi } from 'vitest';
import { getAcpChatResourceManager } from '@core/features/conversations/browser/acp/acp-chat-resource-manager';
import { conversationTaskStoreContributions } from '@core/features/conversations/contributions/browser/task-stores';
import { acpDraftMemento } from '@core/features/conversations/contributions/mementos';
import { mementosWireContract } from '@core/primitives/mementos/api';
import { MementoClient } from '@core/primitives/mementos/browser/memento-client';
import { MementoService } from '@core/services/mementos/node/memento-service';
import {
  MementoPersistenceService,
  mementosSqliteStore,
} from '@core/services/mementos/node/persistence';
import { createMementosWireController } from '@core/services/mementos/node/wire-controller';

const mementos = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('@core/primitives/mementos/browser', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getMementoClient: () => mementos.client,
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectHostAccess: () => undefined,
}));
vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({}),
}));
vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({ FrontendPty: class {} }));
vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => ({}),
}));
vi.mock('@core/features/conversations/api/browser/chat/chat-ui-runtime', () => ({
  getChatUiRuntime: () => ({ createChatState: () => ({ dispose() {} }) }),
}));

it('an unsent draft survives closing and reopening the task', async () => {
  const persistence = new MementoPersistenceService(await mementosSqliteStore.openTemp());
  const service = new MementoService({ persistence });
  const wire = createTestWire(mementosWireContract, createMementosWireController(service));
  const client = new MementoClient(wire.client, { registerBeforeUnload: false });
  mementos.client = client;
  const closeTask = () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    getAcpChatResourceManager('t', 'p').release('c');
    for (const { dispose } of conversationTaskStoreContributions) {
      dispose?.(undefined as never, { taskId: 't' } as never);
    }
    vi.advanceTimersByTime(5_000);
    vi.useRealTimers();
  };
  try {
    getAcpChatResourceManager('t', 'p').acquire('c').setDraftText('not sent yet');
    closeTask();
    const key = { mementoId: acpDraftMemento.id, kind: 'conversation', key: 'c' };
    await vi.waitFor(() => expect(persistence.getRow(key)?.data).toContain('not sent yet'));

    const reopened = getAcpChatResourceManager('t', 'p').acquire('c');
    await vi.waitFor(() => expect(reopened.draftText).toBe('not sent yet'));
  } finally {
    closeTask();
    await client.dispose();
    await wire.dispose();
    await service.dispose();
  }
});
