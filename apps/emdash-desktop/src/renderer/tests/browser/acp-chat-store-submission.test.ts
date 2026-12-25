import type {
  HistoryPage,
  SessionState,
  TranscriptTurn,
} from '@emdash/core/runtimes/acp/api/client';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { toast } from '@emdash/ui/react/primitives';
import {
  client,
  connect,
  createController,
  createWireSessionHub,
  defineContract,
  memoryTransportPair,
} from '@emdash/wire/rpc';
import { observable, runInAction } from 'mobx';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationsContract } from '@core/features/conversations/api';
import { installChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import {
  AcpChatStore,
  type AcpPromptAttachment,
} from '@core/features/conversations/browser/acp/acp-chat-store';
import {
  AcpLiveSession,
  AcpPromptDeliveryUnknownError,
  AcpStartError,
} from '@core/features/conversations/browser/acp/acp-live-session';
import type { ProjectHostAccessState } from '@core/features/projects/api/browser/stores/project-context';
import { availableHistory, transcriptSnapshot } from './acp-transcript-fixtures';

type DraftState = {
  version: '1';
  text: string;
  attachments: Array<{ id: string; mimeType: 'image/png'; name?: string }>;
};

const mementoTestState = vi.hoisted(() => ({
  value: { version: '1' as const, text: '', attachments: [] } as DraftState,
  producer: null as null | (() => DraftState),
  ready: Promise.resolve() as Promise<void>,
  reportError: vi.fn(),
}));

const conversationClientTestState = vi.hoisted(() => ({
  uploadAttachment: vi.fn(),
  downloadAttachment: vi.fn(),
  deleteAttachment: vi.fn(),
}));

vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => ({}),
}));

vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({
    attachments: {
      upload: conversationClientTestState.uploadAttachment,
      download: conversationClientTestState.downloadAttachment,
      delete: conversationClientTestState.deleteAttachment,
    },
  }),
}));

vi.mock('@core/primitives/mementos/browser', () => ({
  getMementoClient: () => ({
    reportError: mementoTestState.reportError,
    subject: () => ({
      get ready() {
        return mementoTestState.ready;
      },
      release: vi.fn(async () => {}),
      handle: () => ({
        get value() {
          return mementoTestState.value;
        },
        update: vi.fn(),
        flush: vi.fn(async () => {}),
        autoPersist: vi.fn((producer: () => DraftState) => {
          mementoTestState.producer = producer;
          return vi.fn();
        }),
      }),
    }),
  }),
}));

const chatSessionTestState = {
  pendingPrompt: null as { id: string; text: string } | null,
};
const setPendingPrompt = vi.fn((prompt: { id: string; text: string } | null) => {
  chatSessionTestState.pendingPrompt = prompt;
});
const transcriptTestState = {
  committedTurns: [] as TranscriptTurn[],
  get displayTurns() {
    return this.committedTurns;
  },
  activeTurnSnapshot: null as TranscriptTurn | null,
};
const historySeed = vi.fn((turns: TranscriptTurn[]) => {
  transcriptTestState.committedTurns = turns;
});
let connectSessionOptions: { onTurnCommitted?: () => void } | undefined;
const connectSession = vi.fn(
  (
    _state: unknown,
    source: {
      sessionState: {
        getSnapshot(): SessionState;
        subscribe(cb: () => void): () => void;
      };
    },
    options: { onTurnCommitted?: () => void } | undefined
  ) => {
    connectSessionOptions = options;
    let previous = source.sessionState.getSnapshot().transcript;
    const update = () => {
      const next = source.sessionState.getSnapshot().transcript;
      transcriptTestState.activeTurnSnapshot = next?.activeTurn ?? null;
      if (
        next &&
        (next.generation !== previous?.generation ||
          next.historyRevision !== previous?.historyRevision)
      )
        options?.onTurnCommitted?.();
      previous = next;
    };
    update();
    return source.sessionState.subscribe(update);
  }
);

describe('AcpChatStore prompt submission', () => {
  it.each(['disconnected', 'disposed', 'buffer-full'] as const)(
    'restores the draft and clears the optimistic prompt after a %s pre-delivery failure',
    async (reason) => {
      const pair = memoryTransportPair();
      const post = vi.fn(pair.left.post);
      const connection = connect(
        {
          ...pair.left,
          post,
          ...(reason === 'buffer-full' ? { onReconnect: () => () => {} } : {}),
        },
        { maxHeldCalls: 0 }
      );
      if (reason === 'disposed') connection.dispose();
      else pair.disconnect();
      const acp = client(
        defineContract({ sendPrompt: conversationsContract.acp.sendPrompt }),
        connection
      );
      const sendPrompt = vi.fn((prompt) =>
        AcpLiveSession.prototype.sendPrompt.call(
          { client: acp, conversationId: 'conversation-1' } as never,
          prompt
        )
      );
      const store = createStore(idleState(), sendPrompt);
      const errorToast = vi.spyOn(toast, 'error');
      try {
        store.setDraftText('keep this prompt');
        store.submitPrompt('keep this prompt');
        await vi.waitFor(() => expect(errorToast).toHaveBeenCalledOnce());
        expect(store.draftText).toBe('keep this prompt');
        expect(chatSessionTestState.pendingPrompt).toBeNull();
        expect(store.unconfirmedPromptIds).toEqual([]);
        expect(sendPrompt).toHaveBeenCalledOnce();
        if (reason !== 'disconnected') expect(post).not.toHaveBeenCalled();
      } finally {
        store.dispose();
        connection.dispose();
        errorToast.mockRestore();
      }
    }
  );

  it.each(['host-check', 'timer', 'retry'] as const)(
    'recovers a timed-out attachment through %s without a new host generation',
    async (trigger) => {
      const hostState = observable.box<ProjectHostAccessState>({
        kind: 'ready',
        hostGeneration: 1,
      });
      const host = {
        get state() {
          return hostState.get();
        },
        get liveAction() {
          return hostState.get().kind === 'ready'
            ? { kind: 'enabled' }
            : { kind: 'disabled', state: hostState.get() };
        },
      };
      const usable = observable.box(true);
      const revalidate = vi.fn<() => Promise<void>>(async () => {
        runInAction(() => usable.set(false));
        throw new Error('Timed out reattaching ACP session');
      });
      const store = new AcpChatStore('conversation-1', 'project-1', 'task-1', host as never);
      store.session = {
        sessionState: { current: idleState },
        get usable() {
          return usable.get();
        },
        revalidate,
        startSession: vi.fn(async () => ({ success: true, data: { sessionId: 'session-1' } })),
        dispose: vi.fn(),
      } as never;
      try {
        runInAction(() => hostState.set({ kind: 'ready', hostGeneration: 2 }));
        await vi.waitFor(() =>
          expect(store.loadError?.message).toBe('Timed out reattaching ACP session')
        );
        expect(store.affordances.canSubmit).toBe(false);
        revalidate.mockImplementation(async () => {
          runInAction(() => usable.set(true));
        });
        if (trigger === 'host-check') {
          runInAction(() =>
            hostState.set({ kind: 'degraded', situation: 'checking', recovery: 'automatic' })
          );
          runInAction(() => hostState.set({ kind: 'ready', hostGeneration: 2 }));
        } else if (trigger === 'retry') {
          store.retry();
        }
        await vi.waitFor(() => expect(store.affordances.canSubmit).toBe(true), { timeout: 3_000 });
        expect(revalidate).toHaveBeenCalledTimes(2);
        expect(store.loadError).toBeNull();
      } finally {
        store.dispose();
      }
    }
  );

  it.each(['active', 'queued', 'history', 'unrelated'] as const)(
    'reconciles a lost acknowledgement using %s state without restoring the draft',
    async (source) => {
      const promptId = crypto.randomUUID();
      const sendPrompt = vi
        .fn()
        .mockRejectedValue(new AcpPromptDeliveryUnknownError(promptId, new Error('disconnected')));
      const live = fakeLiveSession(idleState(), availableHistory(), { sendPrompt });
      const store = await bootstrapWithSession(live.session);
      const errorToast = vi.spyOn(toast, 'error');
      try {
        store.submitPrompt('continue');
        await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([promptId]));
        expect(store.draftText).toBe('');
        expect(errorToast).not.toHaveBeenCalled();
        store.setDraftText('a new draft');
        const turn: TranscriptTurn = {
          id: 'turn',
          seq: 0,
          initiator: 'user',
          items: [
            {
              kind: 'message',
              id: 'message',
              seq: 0,
              role: 'user',
              text: 'continue',
              promptId: source === 'unrelated' ? crypto.randomUUID() : promptId,
            },
          ],
        };
        if (source === 'queued') {
          live.sessionState.set({
            ...idleState(),
            queuedPrompts: [{ id: promptId, text: 'continue', createdAt: 0, updatedAt: 0 }],
          });
        } else if (source === 'history') {
          live.loadHistory.mockResolvedValue({
            success: true,
            data: availableHistory([turn]),
          });
          connectSessionOptions?.onTurnCommitted?.();
        } else {
          live.sessionState.set({ ...idleState(), transcript: transcriptSnapshot(turn) });
        }
        await vi.waitFor(() =>
          expect(store.unconfirmedPromptIds).toEqual(source === 'unrelated' ? [promptId] : [])
        );
        expect(store.draftText).toBe('a new draft');
        expect(sendPrompt).toHaveBeenCalledOnce();
      } finally {
        store.dispose();
        errorToast.mockRestore();
      }
    }
  );

  it('text of a lost follow-up returns to the composer', async () => {
    const reattached = deferred<void>();
    const live = unconfirmedFollowUp({ revalidate: vi.fn(() => reattached.promise) });
    const store = await bootstrapWithSession(live.session);
    const attachment = promptAttachment('attachment-lost', 'data:image/png;base64,AQ==');
    try {
      store.submitPrompt('and update the docs', [attachment]);
      await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([live.promptId]));
      store.setDraftText('a newer thought');
      await vi.waitFor(() => expect(live.session.revalidate).toHaveBeenCalled());
      // It may still have arrived: nothing comes back before the session is reattached.
      expect(store.draftText).toBe('a newer thought');

      reattached.resolve();
      await vi.waitFor(() =>
        expect(store.draftText).toBe('a newer thought\n\nand update the docs')
      );
      expect(store.draftAttachments).toEqual([attachment]);
      expect(store.unconfirmedPromptIds).toEqual([]);
      expect(live.session.sendPrompt).toHaveBeenCalledOnce();
    } finally {
      reattached.resolve();
      store.dispose();
    }
  });

  it.each(['queued', 'history', 'replayed history', 'returned'] as const)(
    'a delivered one does not come back again (%s)',
    async (source) => {
      const text = 'and update the docs';
      const live = unconfirmedFollowUp({
        deleteQueuedPrompt: vi.fn(async () => ok(undefined)),
        revalidate: vi.fn(async () => {
          const prompt = { id: live.promptId, text, createdAt: 0, updatedAt: 0 };
          if (source === 'queued') {
            live.sessionState.set({ ...live.sessionState.current(), queuedPrompts: [prompt] });
          } else if (source === 'returned') {
            live.sessionState.set({ ...suspendedState(), returnedPrompts: [prompt] });
            // The fake state is not observable: make the hand-back read it again.
            runInAction(() => {
              store.session = null;
              store.session = live.session;
            });
          } else {
            const message = {
              kind: 'message' as const,
              id: 'message',
              seq: 0,
              role: 'user' as const,
              text,
              // A provider's own replay does not know our prompt ids.
              ...(source === 'history' ? { promptId: live.promptId } : {}),
            };
            live.loadHistory.mockResolvedValue({
              success: true,
              data: availableHistory([{ id: 'turn', seq: 0, initiator: 'user', items: [message] }]),
            });
          }
        }),
      });
      const store = await bootstrapWithSession(live.session);
      try {
        live.loadHistory.mockClear();
        store.submitPrompt(text);
        await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalled());
        await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([]));
        await new Promise((resolve) => setTimeout(resolve, 20));
        // Core hands a returned prompt back itself, which must not add it twice.
        expect(store.draftText).toBe(source === 'returned' ? text : '');
      } finally {
        store.dispose();
      }
    }
  );

  it('restores a lost follow-up whose text matches an earlier replayed message', async () => {
    const live = unconfirmedFollowUp({ revalidate: vi.fn(async () => {}) });
    const message = {
      kind: 'message' as const,
      id: 'earlier',
      seq: 0,
      role: 'user' as const,
      text: 'continue',
    };
    live.loadHistory.mockResolvedValue({
      success: true,
      data: availableHistory([{ id: 'turn', seq: 0, initiator: 'user', items: [message] }]),
    });
    const store = await bootstrapWithSession(live.session);
    try {
      store.submitPrompt('continue');
      await vi.waitFor(() => expect(store.draftText).toBe('continue'));
    } finally {
      store.dispose();
    }
  });

  it.each(['replayed without ids', 'another prompt id'] as const)(
    'returns the lost one of two follow-ups with the same text (%s)',
    async (source) => {
      const reattached = deferred<void>();
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      const sendPrompt = vi.fn();
      for (const id of ids)
        sendPrompt.mockRejectedValueOnce(
          new AcpPromptDeliveryUnknownError(id, new Error('disconnected'))
        );
      const live = unconfirmedFollowUp({ sendPrompt, revalidate: vi.fn(() => reattached.promise) });
      const store = await bootstrapWithSession(live.session);
      const message = {
        kind: 'message' as const,
        id: 'message',
        seq: 0,
        role: 'user' as const,
        text: 'continue',
        ...(source === 'another prompt id' ? { promptId: ids[1] } : {}),
      };
      // An older message without an id, so the text is looked at in both cases.
      const older = { ...message, id: 'older', text: 'start', promptId: undefined };
      live.loadHistory.mockResolvedValue({
        success: true,
        data: availableHistory([
          { id: 'turn', seq: 0, initiator: 'user', items: [older, { ...message, seq: 1 }] },
        ]),
      });
      try {
        store.submitPrompt('continue');
        store.submitPrompt('continue');
        await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual(ids));
        reattached.resolve();
        await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([]));
        expect(store.draftText).toBe('continue');
      } finally {
        reattached.resolve();
        store.dispose();
      }
    }
  );

  it.each(['queued', 'finished'] as const)(
    'does not restore a follow-up accepted after the history read (%s)',
    async (state) => {
      const text = 'and update the docs';
      const live = unconfirmedFollowUp({
        revalidate: vi.fn(async () => {}),
        // The history read is over and missed it. Only the host's current state has it.
        refreshState: vi.fn(async () => {
          if (state === 'queued') {
            const prompt = { id: live.promptId, text, createdAt: 0, updatedAt: 0 };
            live.sessionState.set({ ...live.sessionState.current(), queuedPrompts: [prompt] });
            return;
          }
          const message = {
            kind: 'message' as const,
            id: 'message',
            seq: 0,
            role: 'user' as const,
            text,
            promptId: live.promptId,
          };
          live.loadHistory.mockResolvedValue({
            success: true,
            data: availableHistory(
              [{ id: 'turn', seq: 0, initiator: 'user', items: [message] }],
              1
            ),
          });
          live.sessionState.set({ ...idleState(), transcript: transcriptSnapshot(null, 1) });
        }),
      });
      const store = await bootstrapWithSession(live.session);
      try {
        live.loadHistory.mockClear();
        store.submitPrompt(text);
        await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalled());
        await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([]));
        expect(store.draftText).toBe('');
        expect(live.session.refreshState).toHaveBeenCalledOnce();
      } finally {
        store.dispose();
      }
    }
  );

  it('does not call a follow-up lost while history is unavailable', async () => {
    const live = unconfirmedFollowUp({ revalidate: vi.fn(async () => {}) });
    const store = await bootstrapWithSession(live.session);
    try {
      live.loadHistory.mockClear();
      live.loadHistory.mockResolvedValue({ success: true, data: unavailableHistory() });
      store.submitPrompt('and update the docs');
      await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(store.draftText).toBe('');
      expect(store.unconfirmedPromptIds).toEqual([live.promptId]);
    } finally {
      store.dispose();
    }
  });

  it('checks a lost follow-up once the host returns on the same generation', async () => {
    const hostState = observable.box<ProjectHostAccessState>({ kind: 'ready', hostGeneration: 1 });
    const delivery = deferred<never>();
    const live = unconfirmedFollowUp({
      sendPrompt: vi.fn(() => delivery.promise),
      revalidate: vi.fn(async () => {}),
    });
    const store = await bootstrapWithSession(live.session, {
      get state() {
        return hostState.get();
      },
      get liveAction() {
        return { kind: hostState.get().kind === 'ready' ? 'enabled' : 'disabled' };
      },
    });
    try {
      store.submitPrompt('and update the docs');
      await vi.waitFor(() => expect(live.session.sendPrompt).toHaveBeenCalled());
      runInAction(() =>
        hostState.set({ kind: 'degraded', situation: 'recovering', recovery: 'automatic' })
      );
      delivery.reject(new AcpPromptDeliveryUnknownError(live.promptId, new Error('disconnected')));
      await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([live.promptId]));
      expect(live.session.revalidate).not.toHaveBeenCalled();

      runInAction(() => hostState.set({ kind: 'ready', hostGeneration: 1 }));
      await vi.waitFor(() => expect(store.draftText).toBe('and update the docs'));
    } finally {
      store.dispose();
    }
  });

  it.each(['failure result', 'rejection'] as const)(
    'failed permission answer shows an error (%s)',
    async (kind) => {
      const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => 'error');
      const resolvePermission = vi.fn(async () => {
        if (kind === 'rejection') throw new Error('Connection lost');
        return { success: false as const, error: { message: 'Connection lost' } };
      });
      const state = idleState();
      state.pendingPermissions = [
        {
          requestId: 'request-1',
          toolCall: { title: 'Run tests' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        },
      ] as never;
      const store = createStore(state, vi.fn(), { resolvePermission });
      try {
        store.resolvePermission('allow');
        await vi.waitFor(() =>
          expect(errorToast).toHaveBeenCalledWith('Failed to answer the permission request', {
            description: 'Connection lost',
          })
        );
        expect(resolvePermission).toHaveBeenCalledWith('request-1', 'allow');
      } finally {
        store.dispose();
        errorToast.mockRestore();
      }
    }
  );

  it('routes retry to host recovery while access is disabled', () => {
    const recover = vi.fn(async () => ({ success: true }));
    const store = new AcpChatStore('conversation-1', 'project-1', 'task-1', {
      state: { kind: 'degraded', situation: 'recovering', recovery: 'automatic' },
      liveAction: { kind: 'disabled' },
      recover,
    } as never);
    try {
      store.retry();
      expect(recover).toHaveBeenCalledOnce();
      expect(store.session).toBeNull();
    } finally {
      store.dispose();
    }
  });

  it('keeps drafting local while rejecting remote actions on an unusable session', () => {
    const remoteAction = vi.fn();
    const store = createStore(idleState(), remoteAction, {
      usable: false,
      setOption: remoteAction,
      cancelTurn: remoteAction,
      deleteQueuedPrompt: remoteAction,
      changeQueuePromptOrder: remoteAction,
    });
    try {
      store.setDraftText('keep writing offline');
      store.setOption('model', 'model');
      store.setOption('mode', 'mode');
      store.setOption('effort', 'high');
      store.setOption('collaboration', 'plan');
      store.stop();
      store.deleteQueuedPrompt('queued');
      store.reorderQueuedPrompts(['queued']);
      expect(remoteAction).not.toHaveBeenCalled();
      expect(store.draftText).toBe('keep writing offline');
      expect(store.affordances.canSubmit).toBe(false);
    } finally {
      store.dispose();
    }
  });

  it('warns about secondary option failures without reporting the accepted change as failed', async () => {
    const warningToast = vi.spyOn(toast, 'warning').mockImplementation(() => 'warning');
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => 'error');
    const setOption = vi.fn(async () => ({
      success: true as const,
      data: {
        reapplyFailures: [
          {
            configId: 'reasoning_effort',
            error: {
              type: 'set_config_failed' as const,
              cause: { name: 'Error', message: 'effort temporarily unavailable' },
            },
          },
        ],
      },
    }));
    const store = createStore(idleState(), vi.fn(), {
      setOption,
      config: {
        current: () => ({
          options: [
            {
              id: 'reasoning_effort',
              name: 'Effort',
              type: 'select',
              currentValue: 'low',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        }),
      },
    });
    try {
      store.setOption('model', 'b');
      await vi.waitFor(() =>
        expect(warningToast).toHaveBeenCalledWith(
          'Setting saved, but some settings could not be restored',
          { description: 'Effort: effort temporarily unavailable' }
        )
      );
      expect(setOption).toHaveBeenCalledWith('model', 'b');
      expect(errorToast).not.toHaveBeenCalled();
    } finally {
      store.dispose();
      warningToast.mockRestore();
      errorToast.mockRestore();
    }
  });

  it('warns when a saved conversation setting could not be remembered for new conversations', async () => {
    const warningToast = vi.spyOn(toast, 'warning').mockImplementation(() => 'warning');
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => 'error');
    const setOption = vi.fn(async () => ({
      success: true as const,
      data: { reapplyFailures: [], preferenceSaveError: 'database unavailable' },
    }));
    const store = createStore(idleState(), vi.fn(), { setOption });
    try {
      store.setOption('model', 'astra');
      await vi.waitFor(() =>
        expect(warningToast).toHaveBeenCalledWith(
          'Setting saved for this conversation, but could not be remembered for new conversations',
          { description: 'database unavailable' }
        )
      );
      expect(setOption).toHaveBeenCalledOnce();
      expect(errorToast).not.toHaveBeenCalled();
    } finally {
      store.dispose();
      warningToast.mockRestore();
      errorToast.mockRestore();
    }
  });

  it('does not report send failure or restore a remotely accepted prompt when the Wire reply is lost', async () => {
    const gate = deferred<void>();
    const received: string[] = [];
    const contract = defineContract({ sendPrompt: conversationsContract.acp.sendPrompt });
    const hub = createWireSessionHub(
      createController(
        contract,
        {
          sendPrompt: async ({ prompt, promptId }) => {
            received.push(prompt.text);
            transcriptTestState.activeTurnSnapshot = {
              id: 'remote-turn',
              seq: 0,
              initiator: 'user',
              items: [
                { kind: 'message', id: 'user', seq: 0, role: 'user', text: prompt.text, promptId },
              ],
            };
            await gate.promise;
            return { success: true as const, data: { queued: false } };
          },
        },
        { validate: 'full' }
      )
    );
    const pair = memoryTransportPair();
    hub.open('desktop', pair.right);
    const connection = connect(pair.left);
    const acp = client(contract, connection);
    const sendPrompt = vi.fn((prompt) =>
      AcpLiveSession.prototype.sendPrompt.call(
        { client: acp, conversationId: 'conversation-1' } as never,
        prompt
      )
    );
    const store = createStore(idleState(), sendPrompt);
    const errorToast = vi.spyOn(toast, 'error');
    try {
      store.submitPrompt('continue');
      await vi.waitFor(() => expect(received).toEqual(['continue']));
      pair.disconnect();
      await vi.waitFor(() =>
        expect(sendPrompt.mock.results[0]?.value).rejects.toBeInstanceOf(
          AcpPromptDeliveryUnknownError
        )
      );
      await Promise.resolve();
      expect(store.draftText).toBe('');
      expect(store.unconfirmedPromptIds).toEqual([]);
      expect(errorToast).not.toHaveBeenCalled();
      expect(received).toEqual(['continue']);
    } finally {
      gate.resolve();
      store.dispose();
      connection.dispose();
      await hub.dispose();
      errorToast.mockRestore();
    }
  });

  beforeAll(() => {
    installChatUiRuntime({
      createChatContext: () => ({}) as never,
      createChatState: () =>
        ({
          session: {
            state: chatSessionTestState,
            setPendingPrompt,
          },
          transcript: {
            state: transcriptTestState,
            history: { replace: historySeed },
            needsHistory: false,
            applyPage(page: HistoryPage) {
              if (page.kind === 'unavailable') return false;
              const pending = chatSessionTestState.pendingPrompt;
              historySeed(page.turns);
              if (pending)
                setPendingPrompt(
                  page.turns.some((turn) =>
                    turn.items.some(
                      (item) => item.kind === 'message' && item.promptId === pending.id
                    )
                  )
                    ? null
                    : pending
                );
              return true;
            },
          },
          scroll: { set: vi.fn() },
          dispose: vi.fn(),
        }) as never,
      createChatView: vi.fn() as never,
      connectSession: connectSession as never,
      pinTopMode: vi.fn(() => ({ kind: 'pin-top', itemId: 'optimistic' })) as never,
      DEFAULT_CONFIG: {} as never,
    });
  });

  beforeEach(() => {
    setPendingPrompt.mockClear();
    chatSessionTestState.pendingPrompt = null;
    transcriptTestState.committedTurns = [];
    transcriptTestState.activeTurnSnapshot = null;
    historySeed.mockClear();
    historySeed.mockImplementation((turns) => {
      transcriptTestState.committedTurns = turns;
    });
    connectSession.mockClear();
    connectSessionOptions = undefined;
    mementoTestState.value = { version: '1', text: '', attachments: [] };
    mementoTestState.producer = null;
    mementoTestState.ready = Promise.resolve();
    mementoTestState.reportError.mockClear();
    conversationClientTestState.uploadAttachment.mockReset();
    conversationClientTestState.downloadAttachment.mockReset();
    conversationClientTestState.deleteAttachment.mockReset();
  });

  it('stages the optimistic prompt before hidden context finishes resolving', async () => {
    let resolveContext!: (value: string | undefined) => void;
    const hiddenContext = new Promise<string | undefined>((resolve) => {
      resolveContext = resolve;
    });
    const sendPrompt = vi.fn(async () => ({ success: true, data: { queued: false } }));
    const store = createStore(idleState(), sendPrompt);

    store.submitPrompt('hello', [], hiddenContext);

    expect(setPendingPrompt).toHaveBeenCalledWith(expect.objectContaining({ text: 'hello' }));
    expect(sendPrompt).not.toHaveBeenCalled();

    resolveContext('resolved context');
    await vi.waitFor(() =>
      expect(sendPrompt).toHaveBeenCalledWith(
        {
          text: 'hello',
          hiddenContext: 'resolved context',
        },
        undefined,
        expect.any(String)
      )
    );
  });

  it('still sends the prompt when optional issue context fails to resolve', async () => {
    const sendPrompt = vi.fn(async () => ({ success: true, data: { queued: false } }));
    const store = createStore(idleState(), sendPrompt);
    store.setDraftText('hello');

    store.submitPrompt('hello', [], Promise.reject(new Error('context unavailable')));

    await vi.waitFor(() =>
      expect(sendPrompt).toHaveBeenCalledWith({ text: 'hello' }, undefined, expect.any(String))
    );
    expect(store.draftText).toBe('');
  });

  it('calls onAccepted once the prompt is accepted', async () => {
    const sendPrompt = vi.fn(async () => ({ success: true, data: { queued: false } }));
    const store = createStore(idleState(), sendPrompt);
    const onAccepted = vi.fn();

    store.submitPrompt('hello', [], undefined, onAccepted);

    await vi.waitFor(() => expect(onAccepted).toHaveBeenCalledTimes(1));
  });

  it('does not call onAccepted when prompt delivery is unconfirmed', async () => {
    const promptId = crypto.randomUUID();
    const sendPrompt = vi
      .fn()
      .mockRejectedValue(new AcpPromptDeliveryUnknownError(promptId, new Error('disconnected')));
    const live = fakeLiveSession(idleState(), availableHistory(), { sendPrompt });
    const store = await bootstrapWithSession(live.session);
    const onAccepted = vi.fn();

    store.submitPrompt('hello', [], undefined, onAccepted);

    await vi.waitFor(() => expect(store.unconfirmedPromptIds).toEqual([promptId]));
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it('does not call onAccepted when the prompt is rejected', async () => {
    const store = createStore(idleState(), vi.fn());
    store.session = null;
    const onAccepted = vi.fn();

    store.submitPrompt('hello', [], undefined, onAccepted);

    await vi.waitFor(() => expect(store.draftText).toBe('hello'));
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it('restores the persisted draft when the live session is unavailable', async () => {
    const store = createStore(idleState(), vi.fn());
    const attachment = promptAttachment('attachment-no-session', 'data:image/png;base64,AQ==');
    store.session = null;
    store.setDraftText('retry me');
    store.addDraftAttachments([attachment]);

    store.submitPrompt(store.draftText, store.draftAttachments);

    await vi.waitFor(() => expect(store.draftText).toBe('retry me'));
    expect(store.draftAttachments).toEqual([attachment]);
    expect(setPendingPrompt).toHaveBeenLastCalledWith(null);
    expect(mementoTestState.producer?.()).toEqual({
      version: '1',
      text: 'retry me',
      attachments: [
        {
          id: 'attachment-no-session',
          mimeType: 'image/png',
          name: 'attachment-no-session.png',
        },
      ],
    });
  });

  it('restores the persisted draft when prompt delivery is rejected', async () => {
    const sendPrompt = vi.fn(async () => ({
      success: false as const,
      error: { type: 'invalid_state' as const, message: 'session unavailable' },
    }));
    const store = createStore(idleState(), sendPrompt);
    const attachment = promptAttachment('attachment-rejected', 'data:image/png;base64,AQ==');
    store.setDraftText('retry me');
    store.addDraftAttachments([attachment]);

    store.submitPrompt(store.draftText, store.draftAttachments);

    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled());
    await vi.waitFor(() => expect(store.draftText).toBe('retry me'));
    expect(store.draftAttachments).toEqual([attachment]);
  });

  it('restores the persisted draft when prompt delivery throws', async () => {
    const sendPrompt = vi.fn(async () => {
      throw new Error('connection lost');
    });
    const store = createStore(idleState(), sendPrompt);
    store.setDraftText('retry me');

    store.submitPrompt(store.draftText);

    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled());
    await vi.waitFor(() => expect(store.draftText).toBe('retry me'));
  });

  it('restores a rejected draft into the retained editor after the composer detaches', async () => {
    const delivery = deferred<void>();
    const sendPrompt = vi.fn(async () => {
      await delivery.promise;
      return {
        success: false as const,
        error: { type: 'invalid_state' as const, message: 'session unavailable' },
      };
    });
    const store = createStore(idleState(), sendPrompt);
    store.setDraftText('retry after switching tabs');
    const view = store.composerModel.attach(document.createElement('div'));
    try {
      store.submitPrompt(store.draftText);
      expect(store.draftText).toBe('');
      expect(view.editor.getText()).toBe('');
      view.detach();
      delivery.resolve();

      await vi.waitFor(() => expect(store.draftText).toBe('retry after switching tabs'));
      expect(store.composerModel.getText()).toBe(store.draftText);
      expect(store.composerModel.getSnapshot().editor).toBeNull();
      const restored = store.composerModel.attach(document.createElement('div'));
      expect(restored.editor === view.editor).toBe(true);
      expect(restored.editor.getText()).toBe('retry after switching tabs');
      restored.detach();
    } finally {
      delivery.resolve();
      store.dispose();
    }
  });

  it('does not overwrite newer composer input when an earlier delivery is rejected', async () => {
    let rejectDelivery!: (result: {
      success: false;
      error: { type: 'invalid_state'; message: string };
    }) => void;
    const sendPrompt = vi.fn(
      () =>
        new Promise<{
          success: false;
          error: { type: 'invalid_state'; message: string };
        }>((resolve) => {
          rejectDelivery = resolve;
        })
    );
    const store = createStore(idleState(), sendPrompt);
    store.setDraftText('first draft');

    store.submitPrompt(store.draftText);
    store.setDraftText('newer draft');
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled());
    rejectDelivery({
      success: false,
      error: { type: 'invalid_state', message: 'session unavailable' },
    });

    await vi.waitFor(() => expect(setPendingPrompt).toHaveBeenLastCalledWith(null));
    expect(store.draftText).toBe('newer draft');
  });

  it('does not cancel a queued prompt that was started from an idle queue', async () => {
    const state = idleState();
    state.queuedPrompts.push({
      id: 'queued-1',
      text: 'hello',
      createdAt: 1,
      updatedAt: 1,
    });
    const changeQueuePromptOrder = vi.fn(async () => ({ success: true, data: undefined }));
    const cancelTurn = vi.fn(async () => ({ success: true, data: undefined }));
    const store = createStore(state, vi.fn());
    Object.assign(store.session!, { changeQueuePromptOrder, cancelTurn });

    store.sendQueuedPromptNow('queued-1');

    await vi.waitFor(() => expect(changeQueuePromptOrder).toHaveBeenCalledWith(['queued-1']));
    expect(cancelTurn).not.toHaveBeenCalled();
  });

  it('clears draft text and attachments on submit', async () => {
    const sendPrompt = vi.fn(async () => ({ success: true, data: { queued: false } }));
    const store = createStore(idleState(), sendPrompt);
    const attachment = promptAttachment('attachment-submit', 'data:image/png;base64,AQ==');
    store.setDraftText('hello');
    store.addDraftAttachments([attachment]);

    store.submitPrompt(store.draftText, store.draftAttachments);

    expect(store.draftText).toBe('');
    expect(store.draftAttachments).toEqual([]);
    await vi.waitFor(() =>
      expect(sendPrompt).toHaveBeenCalledWith(
        {
          text: 'hello',
          attachments: [attachment.ref],
        },
        undefined,
        expect.any(String)
      )
    );
  });

  it('deletes attachment bytes when a draft attachment is removed', async () => {
    conversationClientTestState.deleteAttachment.mockResolvedValue({
      success: true,
      data: undefined,
    });
    const store = createStore(idleState(), vi.fn());
    store.addDraftAttachments([
      promptAttachment('attachment-remove', 'data:image/png;base64,AQ=='),
    ]);

    store.removeDraftAttachment('attachment-remove');

    expect(store.draftAttachments).toEqual([]);
    await vi.waitFor(() =>
      expect(conversationClientTestState.deleteAttachment).toHaveBeenCalledWith({
        conversationId: 'conversation-1',
        attachmentId: 'attachment-remove',
      })
    );
  });

  it('deletes attachment bytes before the live session connects', async () => {
    conversationClientTestState.deleteAttachment.mockResolvedValue({
      success: true,
      data: undefined,
    });
    const store = new AcpChatStore('conversation-1', 'project-1', 'task-1');
    store.addDraftAttachments([
      promptAttachment('attachment-pre-bootstrap', 'data:image/png;base64,AQ=='),
    ]);

    store.removeDraftAttachment('attachment-pre-bootstrap');

    expect(store.session).toBeNull();
    await vi.waitFor(() =>
      expect(conversationClientTestState.deleteAttachment).toHaveBeenCalledWith({
        conversationId: 'conversation-1',
        attachmentId: 'attachment-pre-bootstrap',
      })
    );
  });

  it('persists attachment refs without preview bytes', () => {
    const store = createStore(idleState(), vi.fn());
    store.setDraftText('persist me');
    store.addDraftAttachments([
      promptAttachment('attachment-persist', 'data:image/png;base64,AQ=='),
    ]);

    expect(mementoTestState.producer?.()).toEqual({
      version: '1',
      text: 'persist me',
      attachments: [
        {
          id: 'attachment-persist',
          mimeType: 'image/png',
          name: 'attachment-persist.png',
        },
      ],
    });
  });

  it('does not overwrite local input when memento hydration finishes late', async () => {
    let resolveMemento!: () => void;
    mementoTestState.value = {
      version: '1',
      text: 'stored text',
      attachments: [{ id: 'stored-attachment', mimeType: 'image/png' }],
    };
    mementoTestState.ready = new Promise<void>((resolve) => {
      resolveMemento = resolve;
    });
    const store = createStore(idleState(), vi.fn());
    store.setDraftText('local text');

    resolveMemento();
    await mementoTestState.ready;
    await Promise.resolve();

    expect(store.draftText).toBe('local text');
    expect(store.draftAttachments).toEqual([]);
  });

  it('prunes restored attachment refs when attachment bytes are missing', async () => {
    mementoTestState.value = {
      version: '1',
      text: '',
      attachments: [{ id: 'attachment-missing', mimeType: 'image/png', name: 'missing.png' }],
    };
    conversationClientTestState.downloadAttachment.mockResolvedValue({
      success: false as const,
      error: { type: 'attachment-not-found' as const, message: 'Attachment was not found' },
    });

    const store = createStore(idleState(), vi.fn());

    await vi.waitFor(() =>
      expect(conversationClientTestState.downloadAttachment).toHaveBeenCalledWith({
        conversationId: 'conversation-1',
        attachmentId: 'attachment-missing',
      })
    );
    await vi.waitFor(() => expect(store.draftAttachments).toEqual([]));
  });

  it('keeps restored refs after transient failures and retries after remount', async () => {
    mementoTestState.value = {
      version: '1',
      text: '',
      attachments: [
        {
          id: 'attachment-transient',
          mimeType: 'image/png',
          name: 'attachment-transient.png',
        },
      ],
    };
    conversationClientTestState.downloadAttachment
      .mockResolvedValueOnce({
        success: false as const,
        error: { type: 'invalid_state' as const, message: 'worker unavailable' },
      })
      .mockResolvedValueOnce({
        success: true as const,
        data: {
          meta: {
            id: 'attachment-transient',
            mimeType: 'image/png' as const,
            name: 'attachment-transient.png',
          },
          bytes: async () => new Uint8Array([1]),
        },
      });
    const firstStore = createStore(idleState(), vi.fn());

    await vi.waitFor(() =>
      expect(conversationClientTestState.downloadAttachment).toHaveBeenCalledTimes(1)
    );
    expect(firstStore.draftAttachments).toEqual([promptAttachment('attachment-transient')]);
    firstStore.dispose();

    const secondStore = createStore(idleState(), vi.fn());

    await vi.waitFor(() =>
      expect(secondStore.draftAttachments).toEqual([
        promptAttachment('attachment-transient', 'data:image/png;base64,AQ=='),
      ])
    );
  });

  it('rehydrates restored attachment previews without waiting for the live session', async () => {
    mementoTestState.value = {
      version: '1',
      text: '',
      attachments: [{ id: 'attachment-preview', mimeType: 'image/png', name: 'preview.png' }],
    };
    conversationClientTestState.downloadAttachment.mockResolvedValue({
      success: true as const,
      data: {
        meta: { id: 'attachment-preview', mimeType: 'image/png' as const, name: 'preview.png' },
        bytes: async () => new Uint8Array([1]),
      },
    });

    const store = createStore(idleState(), vi.fn());

    await vi.waitFor(() =>
      expect(store.draftAttachments).toEqual([
        expect.objectContaining({ previewUrl: 'data:image/png;base64,AQ==' }),
      ])
    );
  });

  it('keeps the composer enabled and an optimistic prompt visible while suspended', async () => {
    let finishPrompt!: () => void;
    const sendPrompt = vi.fn(
      () =>
        new Promise<{ success: true; data: { queued: false } }>((resolve) => {
          finishPrompt = () => resolve({ success: true, data: { queued: false } });
        })
    );
    const live = fakeLiveSession(suspendedState(), unavailableHistory(), { sendPrompt });
    const store = await bootstrapWithSession(live.session);

    expect(store.affordances).toMatchObject({
      isWorking: false,
      isBusy: false,
      isResuming: false,
      canSubmit: true,
    });

    store.submitPrompt('wake up');
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalled());
    expect(chatSessionTestState.pendingPrompt).toMatchObject({ text: 'wake up' });

    live.loadHistory.mockClear();
    connectSessionOptions?.onTurnCommitted?.();
    await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledTimes(1));
    expect(chatSessionTestState.pendingPrompt).toMatchObject({ text: 'wake up' });

    finishPrompt();
    store.dispose();
  });

  it('keeps the attached composer available when background activation fails', async () => {
    const loadHistory = vi.fn(async () => ({
      success: false as const,
      error: { type: 'initialize_failed' as const, cause: { message: 'restore failed' } },
    }));
    const live = fakeLiveSession(suspendedState(), unavailableHistory(), {
      loadHistory,
    });

    const store = await bootstrapWithSession(live.session);

    expect(store.session).toBe(live.session);
    expect(store.loadError).not.toBeNull();
    expect(store.affordances).toMatchObject({ isBusy: false, canSubmit: true });
    expect(loadHistory).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('reports a rejected provider option without changing local preferences', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'test-toast');
    const setOption = vi.fn(async () => ({
      success: false as const,
      error: { type: 'set_config_failed' as const, cause: { message: 'rejected' } },
    }));
    const store = createStore(idleState(), vi.fn(), { setOption });
    store.setOption('native-mode', 'agent-full-access');
    await vi.waitFor(() =>
      expect(setOption).toHaveBeenCalledWith('native-mode', 'agent-full-access')
    );
    expect(toastError).toHaveBeenCalled();
    toastError.mockRestore();
    store.dispose();
  });

  it('shows why a prompt could not be sent when the session could not be restored', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'test-toast');
    const message =
      'Could not restore this conversation. Its saved session has been preserved. Internal error: ' +
      'Claude Code skipped the invalid settings file /home/u/.claude/settings.json (Invalid or ' +
      'malformed JSON). Retry loading it.';
    const sendPrompt = vi.fn(async () => ({
      success: false as const,
      error: { type: 'invalid_state' as const, message },
    }));
    const store = createStore(idleState(), sendPrompt);
    try {
      store.submitPrompt('hello');
      await vi.waitFor(() =>
        expect(toastError).toHaveBeenCalledWith('Failed to send message', { description: message })
      );
    } finally {
      toastError.mockRestore();
      store.dispose();
    }
  });

  it('forwards native options including provider-owned defaults', async () => {
    const setOption = vi.fn(async () => ({
      success: true as const,
      data: { reapplyFailures: [] },
    }));
    const store = createStore(idleState(), vi.fn(), { setOption });
    store.setOption('collaboration_mode', 'plan');
    store.setOption('collaboration_mode', 'default');
    await vi.waitFor(() => expect(setOption).toHaveBeenCalledTimes(2));
    expect(setOption.mock.calls).toEqual([
      ['collaboration_mode', 'plan'],
      ['collaboration_mode', 'default'],
    ]);
    store.dispose();
  });

  it('keeps unavailable initial history unknown instead of presenting an empty conversation', async () => {
    const live = fakeLiveSession(suspendedState(), unavailableHistory());
    const store = await bootstrapWithSession(live.session);
    try {
      expect(store.historyKnown).toBe(false);
      expect(store.isEmpty).toBe(false);
      expect(store.loadError).toEqual({
        kind: 'history_unavailable',
        message: 'Conversation history is unavailable. Retry loading this conversation.',
      });
      expect(historySeed).not.toHaveBeenCalled();
    } finally {
      store.dispose();
    }
  });

  it('bounds transient history retries and allows explicit recovery', async () => {
    const live = fakeLiveSession(idleState(), historyPage('retained'), {
      revalidate: vi.fn(async () => {}),
    });
    const store = await bootstrapWithSession(live.session);
    live.loadHistory.mockClear();
    live.loadHistory.mockRejectedValue(new Error('Connection interrupted'));
    vi.useFakeTimers();
    try {
      connectSessionOptions?.onTurnCommitted?.();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(live.loadHistory).toHaveBeenCalledTimes(6);
      expect(store.loadError?.kind).toBe('history_unavailable');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(live.loadHistory).toHaveBeenCalledTimes(6);
      live.loadHistory.mockResolvedValue({ success: true, data: historyPage('recovered') });
      store.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.loadError).toBeNull();
      expect(transcriptTestState.committedTurns[0]?.id).toBe('recovered');
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it('preserves the draft and exposes recovery when a prompt wakes a missing session', async () => {
    const sendPrompt = vi.fn(async () => ({
      success: false as const,
      error: {
        type: 'session_not_found' as const,
        message: 'The agent could not find this saved conversation.',
      },
    }));
    const store = createStore(suspendedState(), sendPrompt);
    try {
      store.setDraftText('keep my draft');
      store.submitPrompt('keep my draft');
      await vi.waitFor(() => expect(store.loadError?.kind).toBe('session_not_found'));
      expect(store.draftText).toBe('keep my draft');
      expect(store.affordances.canSubmit).toBe(false);
      store.submitPrompt('keep my draft');
      expect(sendPrompt).toHaveBeenCalledOnce();
      expect(store.draftText).toBe('keep my draft');
    } finally {
      store.dispose();
    }
  });

  it('does not reload history because a failed restore changes provisional revisions', async () => {
    const live = fakeLiveSession(suspendedState(), historyPage('retained'));
    const store = await bootstrapWithSession(live.session);
    live.loadHistory.mockClear();
    live.loadHistory.mockImplementation(async () => {
      // Bound a broken implementation so the regression cannot starve the test runner.
      if (live.loadHistory.mock.calls.length <= 5) {
        live.sessionState.set({ ...idleState(), lifecycle: 'starting' });
        live.sessionState.set({ ...idleState(), lifecycle: 'replaying', transcript: null });
        live.sessionState.set(suspendedState());
      }
      return {
        success: false,
        error: { type: 'invalid_state', message: 'Could not restore this conversation.' },
      };
    });
    try {
      connectSessionOptions?.onTurnCommitted?.();
      await vi.waitFor(() => expect(store.loadError).not.toBeNull());
      expect(live.loadHistory).toHaveBeenCalledTimes(1);
      expect(transcriptTestState.committedTurns[0]?.id).toBe('retained');
    } finally {
      store.dispose();
    }
  });

  it('keeps history after a restoration error and clears the error when a later refresh succeeds', async () => {
    const live = fakeLiveSession(idleState(), historyPage('original'));
    const store = await bootstrapWithSession(live.session);
    try {
      live.loadHistory.mockResolvedValueOnce({
        success: false,
        error: {
          type: 'invalid_state',
          message: 'Could not restore this conversation.',
        },
      });
      connectSessionOptions?.onTurnCommitted?.();
      await vi.waitFor(() => expect(store.loadError?.message).toContain('Could not restore'));
      expect(transcriptTestState.committedTurns[0]?.id).toBe('original');
      expect(historySeed).toHaveBeenCalledOnce();

      live.loadHistory.mockResolvedValueOnce({ success: true, data: historyPage('recovered') });
      live.sessionState.set({ ...idleState(), transcript: transcriptSnapshot(null, 1) });
      await vi.waitFor(() => expect(transcriptTestState.committedTurns[0]?.id).toBe('recovered'));
      expect(store.loadError).toBeNull();
    } finally {
      store.dispose();
    }
  });

  it('recovers unknown initial history through a later successful history refresh', async () => {
    const live = fakeLiveSession(suspendedState(), unavailableHistory());
    const store = await bootstrapWithSession(live.session);
    try {
      expect(store.historyKnown).toBe(false);
      expect(store.loadError).not.toBeNull();

      live.loadHistory.mockResolvedValueOnce({ success: true, data: historyPage('recovered') });
      live.sessionState.set({ ...idleState(), transcript: transcriptSnapshot(null, 1) });
      await vi.waitFor(() => expect(transcriptTestState.committedTurns[0]?.id).toBe('recovered'));
      expect(store.historyKnown).toBe(true);
      expect(store.loadError).toBeNull();
    } finally {
      store.dispose();
    }
  });

  it.each([
    ['retry', 'transport'],
    ['host-recovery', 'transport'],
    ['retry', 'unavailable'],
    ['host-recovery', 'unavailable'],
  ] as const)(
    'reloads failed bootstrap history through %s after a %s failure with a retained session',
    async (trigger, failure) => {
      const hostState = observable.box<ProjectHostAccessState>({
        kind: 'ready',
        hostGeneration: 1,
      });
      const failed = fakeLiveSession(idleState(), historyPage('initial'), {
        revalidate: vi.fn(async () => {}),
      });
      if (failure === 'unavailable') {
        failed.loadHistory.mockResolvedValueOnce({ success: true, data: unavailableHistory() });
      } else {
        failed.loadHistory.mockRejectedValueOnce(new Error('History unavailable'));
      }
      const recovered = fakeLiveSession(idleState(), historyPage('recovered'));
      const create = vi
        .spyOn(AcpLiveSession, 'create')
        .mockResolvedValueOnce(failed.session)
        .mockResolvedValueOnce(recovered.session);
      const store = new AcpChatStore('conversation-1', 'project-1', 'task-1', {
        get state() {
          return hostState.get();
        },
        liveAction: { kind: 'enabled' },
      } as never);
      try {
        store.bootstrap();
        await vi.waitFor(() => expect(store.historyLoading).toBe(false));
        expect(store.session).toBe(failed.session);
        expect(store.loadError?.kind).toBe(
          failure === 'unavailable' ? 'history_unavailable' : 'generic'
        );
        expect(historySeed).not.toHaveBeenCalled();

        if (trigger === 'retry') store.retry();
        else runInAction(() => hostState.set({ kind: 'ready', hostGeneration: 2 }));

        await vi.waitFor(() =>
          expect(historySeed).toHaveBeenCalledWith([expect.objectContaining({ id: 'recovered' })])
        );
        expect(failed.session.dispose).toHaveBeenCalledOnce();
        expect(recovered.loadHistory).toHaveBeenCalledWith(undefined, 100);
        expect(store.historyLoading).toBe(false);
        expect(store.loadError).toBeNull();
      } finally {
        store.dispose();
        create.mockRestore();
      }
    }
  );

  it('starts fresh in the same conversation and preserves the draft', async () => {
    const failed = fakeLiveSession(suspendedState(), unavailableHistory());
    failed.startSession.mockResolvedValueOnce({
      success: false,
      error: { type: 'session_not_found', message: 'Session missing' },
    });
    const fresh = fakeLiveSession(idleState(), availableHistory());
    const pending = deferred<AcpLiveSession>();
    const create = vi
      .spyOn(AcpLiveSession, 'create')
      .mockResolvedValueOnce(failed.session)
      .mockReturnValueOnce(pending.promise);
    const store = new AcpChatStore('conversation-1', 'project-1', 'task-1');
    try {
      store.bootstrap();
      await vi.waitFor(() => expect(store.loadError?.kind).toBe('session_not_found'));
      store.setDraftText('keep my unsent prompt');
      store.retry({ mode: 'fresh' });
      store.retry({ mode: 'fresh' });
      expect(create.mock.calls).toEqual([['conversation-1'], ['conversation-1']]);
      expect(failed.loadHistory).not.toHaveBeenCalled();
      pending.resolve(fresh.session);
      await vi.waitFor(() => expect(store.historyLoading).toBe(false));
      expect(fresh.startSession).toHaveBeenCalledWith('fresh');
      expect(store.session).toBe(fresh.session);
      expect(store.historyLoading).toBe(false);
      expect(store.loadError).toBeNull();
      expect(store.isEmpty).toBe(true);
      expect(store.draftText).toBe('keep my unsent prompt');
      expect(fresh.session.sendPrompt).not.toHaveBeenCalled();
    } finally {
      store.dispose();
      create.mockRestore();
    }
  });

  it('retains the transcript and draft if creating a fresh session fails', async () => {
    const live = fakeLiveSession(idleState(), historyPage('retained'));
    const store = await bootstrapWithSession(live.session);
    try {
      runInAction(() => {
        store.loadError = { kind: 'session_not_found', message: 'Session missing' };
      });
      store.setDraftText('still here');
      vi.spyOn(AcpLiveSession, 'create').mockRejectedValueOnce(
        new AcpStartError({ type: 'auth_required' })
      );
      store.retry({ mode: 'fresh' });
      await vi.waitFor(() => expect(store.loadError?.kind).toBe('auth_required'));
      expect(store.historyLoading).toBe(false);
      expect(store.draftText).toBe('still here');
      expect(transcriptTestState.committedTurns).toMatchObject([{ id: 'retained' }]);
      expect(live.session.dispose).not.toHaveBeenCalled();
    } finally {
      store.dispose();
    }
  });

  it('keeps the ordinary active-turn completion history refresh', async () => {
    const live = fakeLiveSession(idleState(), historyPage('initial'));
    const store = await bootstrapWithSession(live.session);
    live.loadHistory.mockClear();
    historySeed.mockClear();
    live.loadHistory.mockResolvedValueOnce({ success: true, data: historyPage('completed') });

    connectSessionOptions?.onTurnCommitted?.();

    await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledTimes(1));
    expect(historySeed).toHaveBeenCalledTimes(1);
    expect(historySeed).toHaveBeenCalledWith([expect.objectContaining({ id: 'completed' })]);
    store.dispose();
  });

  it('refreshes amended history without a foreground turn transition', async () => {
    const live = fakeLiveSession(
      { ...idleState(), transcript: transcriptSnapshot() },
      historyPage('initial')
    );
    const store = await bootstrapWithSession(live.session);
    try {
      live.loadHistory.mockClear();
      historySeed.mockClear();
      live.loadHistory.mockResolvedValue({ success: true, data: historyPage('amended') });
      live.sessionState.set({ ...idleState(), transcript: transcriptSnapshot(null, 1) });
      await vi.waitFor(() =>
        expect(historySeed).toHaveBeenCalledWith([expect.objectContaining({ id: 'amended' })])
      );
      expect(live.loadHistory).toHaveBeenCalledTimes(1);
      live.sessionState.set({
        ...idleState(),
        transcript: transcriptSnapshot(null, 1),
        backgroundAgentCount: 1,
      });
      await Promise.resolve();
      expect(live.loadHistory).toHaveBeenCalledTimes(1);
    } finally {
      store.dispose();
    }
  });

  it('keeps rendered history when a suspension-driven refresh is unavailable', async () => {
    const live = fakeLiveSession(idleState(), historyPage('rendered'));
    const store = await bootstrapWithSession(live.session);
    live.loadHistory.mockClear();
    historySeed.mockClear();
    live.loadHistory.mockResolvedValueOnce({ success: true, data: unavailableHistory() });

    connectSessionOptions?.onTurnCommitted?.();

    await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledTimes(1));
    expect(historySeed).not.toHaveBeenCalled();
    expect(transcriptTestState.committedTurns).toEqual([
      expect.objectContaining({ id: 'rendered' }),
    ]);
    store.dispose();
  });

  it('coalesces replay completion into one refresh without dropping the pending prompt', async () => {
    const live = fakeLiveSession(suspendedState(), historyPage('rendered'));
    const store = await bootstrapWithSession(live.session);
    live.loadHistory.mockClear();
    historySeed.mockClear();
    historySeed.mockImplementation((turns) => {
      transcriptTestState.committedTurns = turns;
      setPendingPrompt(null);
    });
    live.loadHistory.mockResolvedValue({ success: true, data: historyPage('replayed') });
    setPendingPrompt({ id: 'optimistic-1', text: 'continue' });

    live.sessionState.set({
      ...idleState(),
      lifecycle: 'replaying',
      transcript: null,
      canSubmit: true,
    });
    expect(store.affordances).toMatchObject({
      isWorking: false,
      isBusy: false,
      isResuming: true,
      canSubmit: true,
    });
    live.sessionState.set(idleState());
    live.sessionState.set(idleState());

    await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledTimes(1));
    expect(historySeed).toHaveBeenCalledTimes(1);
    expect(historySeed).toHaveBeenCalledWith([expect.objectContaining({ id: 'replayed' })]);
    expect(chatSessionTestState.pendingPrompt).toEqual({
      id: 'optimistic-1',
      text: 'continue',
    });
    store.dispose();
  });

  it('does not replace a prompt turn that starts while replay history is loading', async () => {
    let finishHistory!: (result: { success: true; data: HistoryPage }) => void;
    const live = fakeLiveSession(suspendedState(), historyPage('rendered'));
    const store = await bootstrapWithSession(live.session);
    live.loadHistory.mockClear();
    historySeed.mockClear();
    live.loadHistory.mockImplementationOnce(
      () =>
        new Promise<{ success: true; data: HistoryPage }>((resolve) => {
          finishHistory = resolve;
        })
    );

    live.sessionState.set({
      ...idleState(),
      lifecycle: 'replaying',
      transcript: null,
      canSubmit: true,
    });
    live.sessionState.set(idleState());
    await vi.waitFor(() => expect(live.loadHistory).toHaveBeenCalledTimes(1));
    transcriptTestState.activeTurnSnapshot = historyPage('active').turns[0];
    finishHistory({ success: true, data: historyPage('replayed') });
    await Promise.resolve();

    await vi.waitFor(() => expect(historySeed).toHaveBeenCalledWith(historyPage('replayed').turns));
    expect(transcriptTestState.activeTurnSnapshot?.id).toBe('active');
    store.dispose();
  });
});

class FakeRemote<T> {
  private readonly listeners = new Set<(value: T) => void>();

  constructor(private value: T) {}

  current(): T {
    return this.value;
  }

  onChange(listener: (value: T) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  set(value: T): void {
    this.value = value;
    for (const listener of this.listeners) listener(value);
  }
}

function fakeLiveSession(
  state: SessionState,
  initialHistory: HistoryPage,
  overrides: Record<string, unknown> = {}
) {
  const sessionState = new FakeRemote(state);
  const loadHistory = vi.fn<AcpLiveSession['loadHistory']>(async () => ({
    success: true,
    data: initialHistory,
  }));
  const startSession = vi.fn<AcpLiveSession['startSession']>(async () => ({
    success: true,
    data: { sessionId: 'session-1' },
  }));
  const session = {
    startSession,
    sessionState,
    config: new FakeRemote({ availableCommands: [] }),
    usage: new FakeRemote(null),
    plan: new FakeRemote(null),
    terminals: new FakeRemote([]),
    mcpServers: new FakeRemote([]),
    loadHistory,
    refreshState: vi.fn(async () => {}),
    terminalOutput: vi.fn(),
    usable: true,
    sendPrompt: vi.fn(async () => ({ success: true, data: { queued: false } })),
    dispose: vi.fn(),
    ...overrides,
  } as unknown as AcpLiveSession;
  return { session, sessionState, loadHistory, startSession };
}

/** A session whose agent is working, where no reply says whether a follow-up arrived. */
function unconfirmedFollowUp(overrides: Record<string, unknown>) {
  const promptId = crypto.randomUUID();
  const working: SessionState = {
    ...idleState(),
    agentTurnActive: true,
    isGenerating: true,
    canCancel: true,
  };
  const live = fakeLiveSession(working, availableHistory(), {
    sendPrompt: vi
      .fn()
      .mockRejectedValue(new AcpPromptDeliveryUnknownError(promptId, new Error('disconnected'))),
    ...overrides,
  });
  return { ...live, promptId };
}

async function bootstrapWithSession(
  session: AcpLiveSession,
  hostAccess?: object
): Promise<AcpChatStore> {
  vi.spyOn(AcpLiveSession, 'create').mockResolvedValueOnce(session);
  const store = new AcpChatStore('conversation-1', 'project-1', 'task-1', hostAccess as never);
  store.bootstrap();
  await vi.waitFor(() => expect(store.historyLoading).toBe(false));
  return store;
}

function historyPage(turnId: string) {
  return availableHistory([{ id: turnId, seq: 0, initiator: 'user', items: [] }]);
}

function unavailableHistory(): HistoryPage {
  return { kind: 'unavailable' };
}

function createStore(
  state: SessionState,
  sendPrompt: ReturnType<typeof vi.fn>,
  sessionOverrides: Record<string, unknown> = {}
) {
  const store = new AcpChatStore('conversation-1', 'project-1', 'task-1');
  runInAction(() => {
    store.session = {
      usable: true,
      sessionState: { current: () => state },
      config: { current: () => ({ options: [] }) },
      sendPrompt,
      dispose: vi.fn(),
      ...sessionOverrides,
    } as never;
  });
  return store;
}

function promptAttachment(id: string, previewUrl?: string): AcpPromptAttachment {
  return {
    ref: { type: 'attachment', id, mimeType: 'image/png', name: `${id}.png` },
    previewUrl,
  };
}

function idleState(): SessionState {
  return {
    lifecycle: 'ready',
    activeTurnId: null,
    transcript: transcriptSnapshot(),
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
}

function suspendedState(): SessionState {
  return {
    ...idleState(),
    lifecycle: 'closed',
    transcript: null,
    suspended: true,
  };
}
