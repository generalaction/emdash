import * as chatUi from '@emdash/chat-ui';
import type {
  HistoryPage,
  SessionConfigState,
  SessionState,
  TranscriptSubagent,
  TranscriptTurn,
} from '@emdash/core/runtimes/acp/api/client';
import { ok } from '@emdash/shared';
import {
  client,
  connect,
  createController,
  createWireSessionHub,
  defineContract,
  memoryTransportPair,
  replaceableTransport,
} from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { conversationsContract } from '@core/features/conversations/api';
import { installChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { AcpSubagentPanel } from '@core/features/conversations/browser/acp/acp-subagent-panel';
import { AcpSubagentStore } from '@core/features/conversations/browser/acp/acp-subagent-store';
import { ACP_SUBAGENT_TAB_KIND } from '@core/features/conversations/browser/acp/acp-subagent-tabs';
import {
  PaneContext,
  type PaneContextValue,
} from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import { idleSession } from './acp-chat-continuity-harness';

const fixture = vi.hoisted(() => ({ client: undefined as unknown, context: undefined as unknown }));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => fixture.client,
}));
vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => fixture.context,
}));
vi.mock('@core/features/conversations/browser/acp/agent-icon-src', () => ({
  useAgentIconSrc: () => undefined,
}));

const task: TranscriptTurn = {
  id: 'child-turn-0',
  seq: 0,
  initiator: 'user',
  items: [
    { kind: 'message', id: 'task', seq: 0, role: 'user', text: 'Read parser.ts' },
    { kind: 'message', id: 'report', seq: 1, role: 'assistant', text: 'It wraps the reducer.' },
  ],
};

function harness() {
  installChatUiRuntime(chatUi);
  fixture.context = chatUi.createChatContext();
  const generation = crypto.randomUUID();
  const state = cell<SessionState | undefined>(undefined);
  const config = cell<SessionConfigState | undefined>(undefined);
  const info = cell<TranscriptSubagent | null | undefined>(undefined);
  const contract = defineContract({
    acp: defineContract({
      subagent: conversationsContract.acp.subagent,
      loadHistory: conversationsContract.acp.loadHistory,
    }),
  });
  let turns: TranscriptTurn[] = [];
  const loadHistory = vi.fn(
    async (input: {
      conversationId: string;
      subagentSessionId?: string;
    }): Promise<ReturnType<typeof ok<HistoryPage>>> =>
      ok(
        input.subagentSessionId === 'child-1' && turns.length > 0
          ? {
              kind: 'available',
              turns: structuredClone(turns),
              nextCursor: null,
              position: { generation, historyRevision: turns.length, lastCommittedTurnSeq: 0 },
              coverage: { fromSeq: null, beforeSeq: null },
            }
          : { kind: 'unavailable' }
      )
  );
  const hub = createWireSessionHub(
    createController(
      contract,
      { acp: { subagent: expose(contract.acp.subagent, { state, config, info }), loadHistory } },
      { validate: 'full' }
    )
  );
  const transport = replaceableTransport();
  fixture.client = client(contract, connect(transport, { maxHeldCalls: 0 }));
  const pair = memoryTransportPair();
  hub.open('desktop', pair.right);
  transport.install(pair.left);
  const store = new AcpSubagentStore('conversation-1', 'child-1', 'project', 'task');
  return {
    store,
    loadHistory,
    config,
    info,
    drop() {
      turns = [];
      state.set({ ...idleSession, lifecycle: 'ready', canSubmit: false, transcript: null });
    },
    commit() {
      turns = [task];
      state.set({
        ...idleSession,
        canSubmit: false,
        transcript: { generation, historyRevision: 1, lastCommittedTurnSeq: 0, activeTurn: null },
      });
    },
    running(activeTurn: TranscriptTurn) {
      state.set({
        ...idleSession,
        canSubmit: false,
        isGenerating: true,
        transcript: { generation, historyRevision: 0, lastCommittedTurnSeq: null, activeTurn },
      });
    },
    dispose() {
      store.dispose();
      hub.dispose?.();
    },
  };
}

let h: ReturnType<typeof harness> | undefined;
afterEach(() => {
  h?.dispose();
  h = undefined;
});

const texts = (store: AcpSubagentStore) => {
  const { displayTurns, activeTurnSnapshot } = store.chatState.transcript.state;
  const turns = activeTurnSnapshot ? [...displayTurns, activeTurnSnapshot] : displayTurns;
  return turns.flatMap((turn) =>
    turn.items.flatMap((item) => (item.kind === 'message' ? [item.text] : []))
  );
};

function renderPanel(store: AcpSubagentStore) {
  const pane = {
    resolvedTabs: [
      { isActive: true, kind: ACP_SUBAGENT_TAB_KIND, resource: { store, retry: vi.fn() } },
    ],
  };
  return render(
    createElement(
      'div',
      { style: { height: 420 } },
      createElement(
        PaneContext.Provider,
        { value: { pane } as unknown as PaneContextValue },
        createElement(AcpSubagentPanel)
      )
    )
  );
}

describe('AcpSubagentStore', () => {
  it('asks for the subagent history of its conversation', async () => {
    h = harness();
    h.store.bootstrap();
    await vi.waitFor(() => expect(h!.store.loading).toBe(false));
    expect(h.loadHistory).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conversation-1', subagentSessionId: 'child-1' }),
      expect.anything()
    );
    expect(h.store.unavailable).toBe(true);
  });

  it('shows the live turn, then the committed history once the run ends', async () => {
    h = harness();
    h.store.bootstrap();
    await vi.waitFor(() => expect(h!.store.loading).toBe(false));

    h.running({ ...task, id: 'child-turn-0', items: task.items.slice(0, 1) });
    await vi.waitFor(() => expect(texts(h!.store)).toEqual(['Read parser.ts']));

    h.commit();
    await vi.waitFor(() =>
      expect(texts(h!.store)).toEqual(['Read parser.ts', 'It wraps the reducer.'])
    );
    expect(h.store.unavailable).toBe(false);
  });

  it('offers Retry again when a retried history load fails', async () => {
    h = harness();
    h.store.bootstrap();
    await vi.waitFor(() => expect(h!.store.loading).toBe(false));
    h.loadHistory.mockRejectedValueOnce(new Error('host offline'));

    h.store.retry();
    expect(h.store.loading).toBe(true);
    await vi.waitFor(() => expect(h!.store.loading).toBe(false));
    expect(h.store.unavailable).toBe(true);
  });

  it('follows the subagent config and row for the footer', async () => {
    h = harness();
    h.store.bootstrap();
    await vi.waitFor(() => expect(h!.store.loading).toBe(false));

    h.config.set({
      options: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'haiku',
          options: [{ value: 'haiku', name: 'Haiku 5.5' }],
        },
      ],
      availableCommands: [],
    } as SessionConfigState);
    h.info.set({
      kind: 'subagent-session',
      id: 'turn:subagent:child-1',
      seq: 1,
      sessionId: 'child-1',
      title: 'Explore',
      state: 'idle',
      outcome: 'completed',
      startedAt: 0,
      endedAt: 35_000,
    });

    await vi.waitFor(() =>
      expect(h!.store.config?.options?.[0]).toMatchObject({ currentValue: 'haiku' })
    );
    await vi.waitFor(() => expect(h!.store.info).toMatchObject({ outcome: 'completed' }));
  });

  it('uncovers a live turn that streams in while the history is still loading', async () => {
    h = harness();
    let finishLoading: () => void = () => {};
    h.loadHistory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLoading = () =>
            resolve(ok({ kind: 'unavailable' }) as ReturnType<typeof ok<HistoryPage>>);
        })
    );
    h.store.bootstrap();
    await vi.waitFor(() => expect(h!.loadHistory).toHaveBeenCalled());
    await renderPanel(h.store);
    await expect.element(page.getByText('Loading subagent…')).toBeVisible();

    h.running({ ...task, items: task.items.slice(0, 1) });
    await vi.waitFor(() => expect(texts(h!.store)).toEqual(['Read parser.ts']));
    expect(h.store.loading).toBe(true);
    await expect.element(page.getByText('Loading subagent…')).not.toBeInTheDocument();
    await expect.element(page.getByText('Read parser.ts').first()).toBeVisible();
    finishLoading();
  });

  it('uncovers a live turn that streams in while the subagent is unavailable', async () => {
    h = harness();
    h.store.bootstrap();
    await vi.waitFor(() => expect(h!.store.unavailable).toBe(true));
    await renderPanel(h.store);
    await expect.element(page.getByRole('button', { name: 'Retry' })).toBeVisible();

    h.running({ ...task, items: task.items.slice(0, 1) });
    await vi.waitFor(() => expect(texts(h!.store)).toEqual(['Read parser.ts']));
    expect(h.store.unavailable).toBe(true);
    await expect.element(page.getByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    await expect.element(page.getByText('Read parser.ts').first()).toBeVisible();
  });

  it('opens a subagent whose history was already dropped on the notice, without Retry', async () => {
    h = harness();
    h.drop();
    h.info.set({
      kind: 'subagent-session',
      id: 'child-row',
      seq: 0,
      sessionId: 'child-1',
      state: 'idle',
      outcome: 'completed',
      startedAt: 0,
      endedAt: 2500,
    });
    h.store.bootstrap();
    await vi.waitFor(() => expect(h!.store.historyDropped).toBe(true));
    await vi.waitFor(() => expect(h!.store.loading).toBe(false));

    const pane = {
      resolvedTabs: [
        {
          isActive: true,
          kind: ACP_SUBAGENT_TAB_KIND,
          resource: { store: h.store, retry: vi.fn() },
        },
      ],
    };
    await render(
      createElement(
        'div',
        { style: { height: 420 } },
        createElement(
          PaneContext.Provider,
          { value: { pane } as unknown as PaneContextValue },
          createElement(AcpSubagentPanel)
        )
      )
    );
    await expect
      .element(page.getByRole('status'))
      .toHaveTextContent('This subagent’s history was dropped to save memory.');
    await expect.element(page.getByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    await expect.element(page.getByText(/Completed in/)).toBeVisible();
    expect(texts(h.store)).toEqual([]);

    // Retrying a dropped subagent does not ask for history it no longer has.
    const loads = h.loadHistory.mock.calls.length;
    h.store.retry();
    expect(h.store.loading).toBe(false);
    expect(h.loadHistory).toHaveBeenCalledTimes(loads);
  });

  it('shows the eviction notice and footer without Retry, then displays resumed output', async () => {
    h = harness();
    h.commit();
    h.config.set({
      options: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'haiku',
          options: [{ value: 'haiku', name: 'Haiku' }],
        },
      ],
      availableCommands: [],
    });
    h.info.set({
      kind: 'subagent-session',
      id: 'child-row',
      seq: 0,
      sessionId: 'child-1',
      state: 'idle',
      outcome: 'completed',
      startedAt: 0,
      endedAt: 2500,
    });
    h.store.bootstrap();
    await vi.waitFor(() => expect(texts(h!.store)).toContain('It wraps the reducer.'));

    const pane = {
      resolvedTabs: [
        {
          isActive: true,
          kind: ACP_SUBAGENT_TAB_KIND,
          resource: { store: h.store, retry: vi.fn() },
        },
      ],
    };
    await render(
      createElement(
        'div',
        { style: { height: 420 } },
        createElement(
          PaneContext.Provider,
          { value: { pane } as unknown as PaneContextValue },
          createElement(AcpSubagentPanel)
        )
      )
    );
    h.drop();
    await expect
      .element(page.getByRole('status'))
      .toHaveTextContent('This subagent’s history was dropped to save memory.');
    await expect.element(page.getByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    await expect.element(page.getByText('Haiku', { exact: true })).toBeVisible();
    await expect.element(page.getByText(/Completed in/)).toBeVisible();
    expect(texts(h.store)).toEqual([]);

    h.running({
      ...task,
      items: [{ kind: 'message', id: 'new', seq: 0, role: 'assistant', text: 'Resumed' }],
    });
    await vi.waitFor(() => expect(texts(h!.store)).toEqual(['Resumed']));
    await expect
      .element(page.getByText('This subagent’s history was dropped to save memory.'))
      .not.toBeInTheDocument();
    await expect.element(page.getByText('Haiku', { exact: true })).toBeVisible();
  });
});
