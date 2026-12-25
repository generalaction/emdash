import { deferred } from '@emdash/shared/testing';
import { createTestWire } from '@emdash/wire/testing';
import { runInAction } from 'mobx';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getAcpChatResourceManager } from '@core/features/conversations/browser/acp/acp-chat-resource-manager';
import type { AcpChatStore } from '@core/features/conversations/browser/acp/acp-chat-store';
import {
  AcpPromptDeliveryUnknownError,
  type AcpLiveSession,
} from '@core/features/conversations/browser/acp/acp-live-session';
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
  getChatUiRuntime: () => ({
    createChatState: () => ({
      dispose() {},
      session: { state: { pendingPrompt: null } },
      transcript: { state: { displayTurns: [], activeTurnSnapshot: null } },
    }),
  }),
}));

const PROMPT_ID = '11111111-2222-4333-8444-555555555555';
let persistence: MementoPersistenceService;
let client: MementoClient;
let stop: () => Promise<void>;

beforeEach(async () => {
  persistence = new MementoPersistenceService(await mementosSqliteStore.openTemp());
  const service = new MementoService({ persistence });
  const wire = createTestWire(mementosWireContract, createMementosWireController(service));
  client = new MementoClient(wire.client, { registerBeforeUnload: false });
  mementos.client = client;
  stop = async () => {
    await client.dispose();
    await wire.dispose();
    await service.dispose();
  };
});

afterEach(async () => {
  closeTask();
  await stop();
});

const openChat = () => getAcpChatResourceManager('t', 'p').acquire('c');
const savedDraft = () =>
  persistence.getRow({ mementoId: acpDraftMemento.id, kind: 'conversation', key: 'c' })?.data;

function closeTask(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  getAcpChatResourceManager('t', 'p').release('c');
  for (const { dispose } of conversationTaskStoreContributions) {
    dispose?.(undefined as never, { taskId: 't' } as never);
  }
  vi.advanceTimersByTime(5_000);
  vi.useRealTimers();
}

/** Sends while the agent works. Whether it arrived stays unknown: reattaching never finishes. */
function send(store: AcpChatStore, text: string, reply: Promise<never>): void {
  runInAction(() => {
    store.session = {
      usable: true,
      sessionState: {
        current: () => ({ isGenerating: true, queuedPrompts: [], pendingPermissions: [] }),
      },
      config: { current: () => ({}) },
      sendPrompt: () => reply,
      revalidate: (signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
      dispose() {},
    } as unknown as AcpLiveSession;
  });
  store.submitPrompt(text);
}

const unknownDelivery = () =>
  new AcpPromptDeliveryUnknownError(PROMPT_ID, new Error('disconnected'));

it('an unsent draft survives closing and reopening the task', async () => {
  openChat().setDraftText('not sent yet');
  closeTask();
  await vi.waitFor(() => expect(savedDraft()).toContain('not sent yet'));
  const reopened = openChat();
  await vi.waitFor(() => expect(reopened.draftText).toBe('not sent yet'));
});

it('a prompt whose delivery is unknown survives closing the task before the reattach', async () => {
  const store = openChat();
  send(store, 'and update the docs', Promise.reject(unknownDelivery()));
  await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([PROMPT_ID]));
  store.setDraftText('a newer thought');
  expect(store.draftText).toBe('a newer thought');

  closeTask();
  await vi.waitFor(() => expect(savedDraft()).toContain('a newer thought'));
  const reopened = openChat();
  await vi.waitFor(() => expect(reopened.draftText).toBe('a newer thought\n\nand update the docs'));
});

it('a prompt whose delivery is unknown is saved without closing the chat, for a quit', async () => {
  const store = openChat();
  send(store, 'and update the docs', Promise.reject(unknownDelivery()));
  await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([PROMPT_ID]));
  await client.flush();
  expect(savedDraft()).toContain('and update the docs');
  expect(store.draftText).toBe('');
});

it.each(['closed', 'reopened'] as const)(
  'a send that fails after the task closed keeps its text (%s)',
  async (state) => {
    const reply = deferred<never>();
    send(openChat(), 'and update the docs', reply.promise);
    closeTask();
    if (state === 'closed') {
      reply.reject(unknownDelivery());
      await vi.waitFor(() => expect(savedDraft()).toContain('and update the docs'));
    } else {
      const reopened = openChat();
      reply.reject(unknownDelivery());
      await vi.waitFor(() => expect(reopened.unconfirmedPromptIds).toEqual([PROMPT_ID]));
    }
  }
);
