import * as chatUi from '@emdash/chat-ui';
import type {
  SessionConfigState,
  SessionMcpServer,
  SessionState,
  SessionUsage,
  PlanState,
  QueuedPrompt,
  TerminalState,
  TranscriptTurn,
} from '@emdash/core/runtimes/acp/api/client';
import '@emdash/chat-ui/style.css';
import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { ChatComposer, type PromptEditorModel } from '@emdash/ui/react/components';
import { toast } from '@emdash/ui/react/primitives';
import '@emdash/ui/style.css';
import {
  client,
  connect,
  createController,
  createWireSessionHub,
  defineContract,
  memoryTransportPair,
  WireError,
} from '@emdash/wire/rpc';
import { cell, expose, flushStateTurn, peek } from '@emdash/wire/state';
import { observable, runInAction } from 'mobx';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeAll, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { conversationsContract } from '@core/features/conversations/api';
import { chatMentionProvider } from '@core/features/conversations/api/browser/chat/chat-mention-provider';
import { installChatUiRuntime } from '@core/features/conversations/api/browser/chat/chat-ui-runtime';
import { diffCommentsMention } from '@core/features/conversations/api/browser/chat/diff-comments-mention';
import { emptyProviderSettings } from '@core/features/conversations/api/provider-settings';
import type { ProviderSettingsSnapshot } from '@core/features/conversations/api/provider-settings';
import { AcpChatPanel } from '@core/features/conversations/browser/acp/acp-chat-panel';
import { AcpChatStore } from '@core/features/conversations/browser/acp/acp-chat-store';
import type { AcpLiveSession } from '@core/features/conversations/browser/acp/acp-live-session';
import { ACP_DRAFT_MAX_LENGTH } from '@core/features/conversations/contributions/mementos';
import { DraftCommentsStore } from '@core/features/source-control/api/browser/diff-view/stores/draft-comments-store';
import { openModal } from '@core/manifests/browser/modal-api';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import type { AgentMetadata } from '@core/primitives/agents/api';
import { availableHistory, transcriptSnapshot } from './acp-transcript-fixtures';
const fixture = vi.hoisted(() => ({
  client: undefined as unknown,
  context: undefined as unknown,
  store: undefined as unknown,
  restored: false,
  providerId: 'codex',
  savedOptions: {} as Record<string, string | boolean>,
  settings: undefined as ProviderSettingsSnapshot | undefined,
  draftComments: undefined as DraftCommentsStore | undefined,
  agents: [] as Array<
    Pick<AgentMetadata, 'id' | 'name'> & {
      capabilities: Pick<AgentMetadata['capabilities'], 'auth'>;
    }
  >,
  pane: undefined as
    | {
        readonly resolvedTabs: unknown[];
      }
    | undefined,
}));
beforeAll(() => {
  (
    globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT: boolean;
    }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => fixture.client,
}));
vi.mock('@core/features/conversations/api/browser/provider-preferences', () => ({
  useProviderSettings: () => ({ settings: fixture.settings ?? emptyProviderSettings, ready: true }),
}));
vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => fixture.context,
}));
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: {
    get: () => ({
      conversations: new Map([
        [
          'startup-diagnostic',
          {
            seen: true,
            data: {
              providerId: fixture.providerId,
              sessionId: fixture.restored ? 'existing-session' : undefined,
              options: fixture.savedOptions,
            },
          },
        ],
      ]),
    }),
  },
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
        update: () => {},
        flush: async () => {},
      }),
    }),
  }),
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({
    pane: fixture.pane ?? {
      resolvedTabs: [{ isActive: true, kind: 'acp-chat', resource: { store: fixture.store } }],
    },
  }),
}));
vi.mock('@core/features/agents/api/browser/use-agents', () => ({
  useAgents: () => ({ data: fixture.agents }),
}));
vi.mock('@core/features/agents/api/browser/use-agent-metadata', () => ({
  useAgentMetadata: () => ({ data: [{ id: 'codex', name: 'Codex' }] }),
}));
vi.mock('@core/features/agents/contributions/browser/agent-icon', () => ({
  AgentIcon: () => null,
}));
vi.mock('@core/features/conversations/browser/acp/agent-icon-src', () => ({
  useAgentIconSrc: () => undefined,
}));
vi.mock('@core/features/integrations/api/browser/use-connected-issue-providers', () => ({
  useConnectedIssueProviders: () => ({ connectedProviders: [], isProviderUsable: () => false }),
}));
vi.mock('@core/features/integrations/contributions/browser/integration-icon', () => ({
  IntegrationIcon: () => null,
}));
vi.mock('@core/features/library/api/browser/prompts/use-prompt-library', () => ({
  usePromptLibrary: () => ({ value: [] }),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectHostAccess: () => undefined,
  getProjectSshConnectionId: () => undefined,
  getProjectStore: () => undefined,
  getProjectViewStore: () => undefined,
  projectData: () => undefined,
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  asProvisioned: () => undefined,
  getTaskStore: () => (fixture.draftComments ? { get: () => fixture.draftComments } : undefined),
  getRegisteredTaskData: () => undefined,
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => undefined,
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => undefined },
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ openModal: vi.fn() }));
vi.mock('@core/features/conversations/browser/acp/transcript-file-commands', () => ({
  createTranscriptFileCommands: () => ({}),
}));

it('ellipsizes the empty composer on one line at narrow widths', async () => {
  const parent = document.createElement('div');
  parent.style.width = '500px';
  document.body.append(parent);
  const root = createRoot(parent);

  try {
    await act(async () => root.render(<ChatComposer onSubmit={vi.fn()} />));
    const placeholder = page.getByText('Send a message, tag @files or use /commands', {
      exact: true,
    });
    await expect.element(placeholder).toBeVisible();
    const text = placeholder.element();
    const fullHeight = text.getBoundingClientRect().height;
    expect(text.scrollWidth).toBe(text.clientWidth);

    parent.style.width = '160px';
    expect(text.getBoundingClientRect().height).toBe(fullHeight);
    expect(text.scrollWidth).toBeGreaterThan(text.clientWidth);
    expect(getComputedStyle(text).textOverflow).toBe('ellipsis');
  } finally {
    await act(async () => root.unmount());
    parent.remove();
  }
});

it.each(['closed', 'unusable', 'detached during reorder'])(
  'explains why Send now cannot finish (%s)',
  async (reason) => {
    installChatUiRuntime(chatUi);
    const context = chatUi.createChatContext();
    fixture.context = context;
    const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
    const notice = vi.spyOn(toast, 'error');
    const reorder = vi.fn(async () => {
      runInAction(() => {
        store.session = null;
      });
      return ok(undefined);
    });
    const cancelTurn = vi.fn();
    try {
      runInAction(() => {
        store.session = {
          usable: reason !== 'unusable',
          config: { current: () => ({}) },
          sessionState: {
            current: () =>
              reason === 'detached during reorder'
                ? {
                    lifecycle: 'working',
                    activeTurnId: 'old',
                    canCancel: true,
                    queuedPrompts: [{ id: 'selected' }],
                  }
                : { lifecycle: 'closed', suspended: true, queuedPrompts: [] },
          },
          changeQueuePromptOrder: reorder,
          cancelTurn,
          dispose: () => {},
        } as unknown as AcpLiveSession;
      });
      store.sendQueuedPromptNow('selected');
      await vi.waitFor(() =>
        expect(notice).toHaveBeenCalledWith('Failed to send queued prompt', {
          description: 'Chat session is not ready',
        })
      );
      expect(reorder).toHaveBeenCalledTimes(reason === 'detached during reorder' ? 1 : 0);
      expect(cancelTurn).not.toHaveBeenCalled();
    } finally {
      notice.mockRestore();
      store.dispose();
      context.dispose();
      fixture.context = undefined;
    }
  }
);

it.each(['/foo', '@nomatch', '@file'])(
  'Escape in a queued edit with %s dismisses only a visible menu first',
  async (query) => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const editor = page.getByRole('textbox', { name: 'Edit queued prompt' });
    try {
      await act(async () =>
        root.render(
          <ChatComposer
            queuedPrompts={[{ id: 'one', text: 'original' }]}
            onEditQueuedPrompt={vi.fn()}
            onReorderQueuedPrompts={vi.fn()}
            onDeleteQueuedPrompt={vi.fn()}
            onSendQueuedPromptNow={vi.fn()}
            onSubmit={vi.fn()}
            mentionProvider={{
              search: async (q) =>
                q === 'file'
                  ? [{ kind: 'file', id: 'file.ts', label: 'file.ts', name: 'file.ts' }]
                  : [],
            }}
          />
        )
      );
      await act(async () => page.getByRole('button', { name: 'Edit queued prompt 1' }).click());
      await act(async () => userEvent.keyboard(`{ControlOrMeta>}a{/ControlOrMeta}${query}`));
      if (query === '@file') {
        await expect.element(page.getByRole('option')).toBeVisible();
        await act(async () => userEvent.keyboard('{Escape}'));
        await expect.element(page.getByRole('option')).not.toBeInTheDocument();
        await expect.element(editor).toHaveFocus();
      }
      await act(async () => userEvent.keyboard('{Escape}'));
      expect(editor.query()).toBeNull();
      await expect.element(page.getByRole('textbox')).toHaveFocus();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  }
);

it('returns focus to an uncontrolled queued edit after a failed save and clears its stale error on input', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const save = deferred<boolean>();
  const editor = page.getByRole('textbox', { name: 'Edit queued prompt' });
  try {
    await act(async () =>
      root.render(
        <ChatComposer
          queuedPrompts={[{ id: 'one', text: 'original' }]}
          onEditQueuedPrompt={() => save.promise}
          onReorderQueuedPrompts={vi.fn()}
          onDeleteQueuedPrompt={vi.fn()}
          onSendQueuedPromptNow={vi.fn()}
          onSubmit={vi.fn()}
        />
      )
    );
    await act(async () => page.getByRole('button', { name: 'Edit queued prompt 1' }).click());
    await act(async () => page.getByRole('button', { name: 'Save queued prompt' }).click());
    await act(async () => save.resolve(false));
    const error = page.getByText('Could not save changes');
    await expect.element(error).toBeVisible();
    expect.soft(document.activeElement === editor.element()).toBe(true);
    await act(async () => editor.click());
    await act(async () => userEvent.keyboard('!'));
    expect(error.query()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('warns only when the visible ACP draft exceeds the saved length, including returned text', async () => {
  fixture.restored = false;
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
  fixture.store = store;
  const parent = document.createElement('div');
  document.body.append(parent);
  const root = createRoot(parent);
  const warning = 'This draft is too long to save in full.';
  const warned = () => parent.textContent?.includes(warning);
  const setText = (text: string) => act(async () => store.setDraftText(text));
  const limit = ACP_DRAFT_MAX_LENGTH;
  const draft = 'a'.repeat(limit);
  // ComposerForStore reads this once per render. Editing should only update the warning.
  const render = vi.spyOn(projectAvailabilityUi, 'getLiveActionDisabledReason');
  try {
    await act(async () => root.render(<AcpChatPanel />));
    const input = page.getByRole('textbox');
    await expect.element(input).toHaveFocus();
    const editor = input.element();
    expect(render).toHaveBeenCalled();
    render.mockClear();
    await setText(draft.slice(1));
    await setText(draft);
    expect(warned()).toBe(false);
    expect(render).not.toHaveBeenCalled();

    await act(async () => userEvent.keyboard('x'));
    expect(store.draftText.length).toBe(limit + 1);
    expect(warned()).toBe(true);
    const status = parent.querySelector('[role="status"]');
    expect(status?.textContent).toContain(warning);
    await act(async () => userEvent.keyboard('y{Backspace}'));
    expect(parent.querySelector('[role="status"]')).toBe(status);
    expect(render).not.toHaveBeenCalled();
    await act(async () => userEvent.keyboard('{Backspace}'));
    expect(store.draftText.length).toBe(limit);
    expect(warned()).toBe(false);
    expect(input.element()).toBe(editor);
    await expect.element(input).toHaveFocus();

    await setText(draft.slice(2) + '😀');
    expect(warned()).toBe(false);
    await setText(draft.slice(1) + '😀');
    expect(warned()).toBe(true);
    const edit = { prompt: { id: 'q', text: 'queued' }, text: draft + 'x' };
    await act(async () => store.setQueuedPromptEdit(edit));
    expect(warned()).toBe(false);
    await act(async () => store.setQueuedPromptEdit(null));
    expect(warned()).toBe(true);

    await setText(draft.slice(14));
    expect(warned()).toBe(false);
    const returnedPrompts = ['first', 'second'].map((text) => ({
      id: text,
      text,
      createdAt: 1,
      updatedAt: 1,
    }));
    await act(async () => {
      runInAction(() => {
        store.session = {
          sessionState: {
            current: () => ({ returnedPrompts, queuedPrompts: [], pendingPermissions: [] }),
          },
          config: { current: () => ({ availableCommands: [] }) },
          mcpServers: { current: () => [] },
          deleteQueuedPrompt: async () => ok(undefined),
          dispose: vi.fn(),
        } as unknown as AcpLiveSession;
      });
    });
    expect(store.draftText.length).toBe(limit + 1);
    expect(store.draftText.endsWith('\n\nfirst\n\nsecond')).toBe(true);
    expect(warned()).toBe(true);
  } finally {
    render.mockRestore();
    await act(async () => root.unmount());
    parent.remove();
    store.dispose();
    context.dispose();
    fixture.store = undefined;
    fixture.context = undefined;
  }
});

it('edits and sends queued prompts from explicit row actions without disturbing the current draft', async () => {
  await page.viewport(1100, 800);
  fixture.restored = false;
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({ mentionProvider: chatMentionProvider });
  fixture.context = context;
  const attachment = { type: 'attachment', id: 'queued-image', mimeType: 'image/png' } as const;
  const original: QueuedPrompt = {
    id: 'queued-1',
    text: 'Original queued text',
    attachments: [attachment],
    hiddenContext: 'Keep existing context',
    createdAt: 1,
    updatedAt: 1,
  };
  const prompts: QueuedPrompt[] = [
    original,
    {
      id: 'queued-2',
      text: 'Later prompt',
      createdAt: 2,
      updatedAt: 2,
    },
  ];
  const queued = observable.box(prompts);
  const returned = observable.box<QueuedPrompt[]>([]);
  const deleteQueuedPrompt = vi.fn<AcpLiveSession['deleteQueuedPrompt']>(async (id) => {
    runInAction(() => returned.set(returned.get().filter((prompt) => prompt.id !== id)));
    return ok(undefined);
  });
  const currentTurn = observable.box<string | null>('active-turn');
  const backgroundCount = observable.box(0);
  const replaying = observable.box(false);
  const editSaved = deferred<void>();
  const editQueuedPrompt = vi.fn<AcpLiveSession['editQueuedPrompt']>(async (id, input) => {
    await editSaved.promise;
    runInAction(() =>
      queued.set(
        queued.get().map((prompt) => (prompt.id === id ? { ...prompt, ...input } : prompt))
      )
    );
    return ok(undefined);
  });
  const sendPrompt = vi.fn();
  const reordered = deferred<ReturnType<typeof ok<undefined>>>();
  const changeQueuePromptOrder = vi.fn(() => reordered.promise);
  const cancelTurn = vi.fn(async () => ok(undefined));
  const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
  fixture.store = store;
  runInAction(() => {
    store.historyLoading = false;
    store.setDraftText('Unsent follow-up draft');
    store.session = {
      usable: true,
      sessionState: {
        current: () => ({
          canSubmit: true,
          lifecycle: replaying.get() ? 'replaying' : currentTurn.get() ? 'working' : 'ready',
          canCancel: !replaying.get(),
          activeTurnId: currentTurn.get(),
          agentTurnActive: currentTurn.get() === null && !backgroundCount.get(),
          backgroundAgentCount: backgroundCount.get(),
          isGenerating: true,
          pendingPermissions: [],
          queuedPrompts: queued.get(),
          returnedPrompts: returned.get(),
        }),
      },
      config: { current: () => ({ availableCommands: [] }) },
      usage: { current: () => null },
      mcpServers: { current: () => [] },
      editQueuedPrompt,
      deleteQueuedPrompt,
      changeQueuePromptOrder,
      cancelTurn,
      sendPrompt,
      dispose: () => {},
    } as unknown as AcpLiveSession;
  });

  const parent = document.createElement('div');
  parent.style.cssText = 'width:1000px;height:700px;position:relative;font-family:system-ui';
  parent.className = 'emlight';
  document.body.append(parent);
  const root = createRoot(parent);
  const edit = page.getByRole('button', { name: 'Edit queued prompt 1' });
  const start = () => act(async () => edit.click());
  const discard = page.getByRole('button', { name: 'Discard queued prompt changes' });
  const save = page.getByRole('button', { name: 'Save queued prompt' });
  const visibleEditor = page.getByRole('textbox');
  const editText = async (text: string) => {
    await act(async () => {
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
      await userEvent.keyboard(text);
    });
  };

  try {
    await act(async () => root.render(<AcpChatPanel />));
    await act(async () => page.getByText(original.text, { exact: true }).click());
    await expect.element(visibleEditor).toHaveTextContent('Unsent follow-up draft');
    expect(edit.element().querySelector('svg.lucide-pencil')).not.toBeNull();
    await start();
    await expect.element(page.getByRole('textbox', { name: 'Edit queued prompt' })).toHaveFocus();
    await expect.element(page.getByRole('button', { name: 'Stop generation' })).toBeVisible();
    await expect.element(visibleEditor).toHaveTextContent(original.text);
    expect(parent.querySelector('textarea')).toBeNull();
    expect(save.element().querySelector('svg.lucide-check')).not.toBeNull();
    await act(async () => userEvent.keyboard('!'));
    expect(visibleEditor.element().textContent).toBe(`${original.text}!`);
    await editText('Discard this');
    await act(async () => userEvent.keyboard('{Escape}'));
    await expect.element(visibleEditor).toHaveTextContent('Unsent follow-up draft');
    expect(editQueuedPrompt).not.toHaveBeenCalled();
    expect(queued.get()[0]?.text).toBe(original.text);

    await start();
    await editText('Keep this');
    const focusDraft = vi.spyOn(store.composerModel, 'focus');
    await act(async () => root.render(<AcpChatPanel key="back-to-edit" />));
    expect(focusDraft).not.toHaveBeenCalled();
    await expect.element(visibleEditor).toHaveFocus();
    focusDraft.mockRestore();
    await act(async () => save.click());
    expect(editQueuedPrompt).toHaveBeenCalledWith(original.id, {
      text: 'Keep this',
      attachments: original.attachments,
      hiddenContext: original.hiddenContext,
    });

    // The conversation store survives while its composer remounts on tab changes.
    await act(async () => root.render(<AcpChatPanel key="reopened" />));
    const queuedEditor = page.getByRole('textbox', { name: 'Edit queued prompt' });
    await expect.element(queuedEditor).toHaveTextContent('Keep this');
    await expect.element(queuedEditor).toHaveAttribute('contenteditable', 'false');
    await expect.element(save).toBeDisabled();
    await expect.element(discard).toBeDisabled();
    await act(async () => editSaved.resolve());
    expect(queued.get()[0]?.text).toBe('Keep this');
    expect(queued.get().map(({ id }) => id)).toEqual(['queued-1', 'queued-2']);
    await expect.element(visibleEditor).toHaveTextContent('Unsent follow-up draft');
    expect(sendPrompt).not.toHaveBeenCalled();

    // A failed save belongs to the edit, even if its composer was detached at completion.
    const failed = deferred<void>();
    editQueuedPrompt.mockImplementationOnce(async () => {
      await failed.promise;
      throw new Error('Connection interrupted');
    });
    await start();
    await act(async () => save.click());
    await act(async () => root.render(null));
    await act(async () => failed.resolve());
    await act(async () => root.render(<AcpChatPanel key="back-after-failure" />));
    const failure = page.getByText('Could not save changes');
    await expect.element(failure).toBeVisible();
    await editText('Retry this edit');
    await expect.element(failure).not.toBeInTheDocument();

    const retry = deferred<void>();
    editQueuedPrompt.mockImplementationOnce(async () => {
      await retry.promise;
      throw new Error('Connection interrupted again');
    });
    await act(async () => save.click());
    await act(async () => retry.resolve());
    await expect.element(failure).toBeVisible();
    await expect.element(queuedEditor).toHaveFocus();
    const updateHint = vi.spyOn(toast, 'info');
    const updateRequired = new WireError(
      'CONTRACT_MISMATCH',
      'Update this machine’s workspace server.',
      {
        delivery: 'not-sent',
      }
    );
    editQueuedPrompt.mockRejectedValueOnce(updateRequired);
    await act(async () => save.click());
    expect(updateHint).toHaveBeenCalledWith(updateRequired.message);
    await expect.element(queuedEditor).toHaveTextContent('Retry this edit');
    const finalSave = deferred<void>();
    editQueuedPrompt.mockImplementationOnce(async () => {
      await finalSave.promise;
      return ok(undefined);
    });
    await act(async () => save.click());
    await expect.element(failure).not.toBeInTheDocument();
    await act(async () => finalSave.resolve());

    await start();
    await editText('Keep my edit visible');
    await act(async () => runInAction(() => queued.set([])));
    await expect.element(page.getByText('Prompt left the queue')).toBeVisible();
    await expect.element(save).toBeDisabled();
    await expect.element(visibleEditor).toHaveTextContent('Keep my edit visible');
    await act(async () => discard.click());
    await expect.element(visibleEditor).toHaveTextContent('Unsent follow-up draft');

    await act(async () => runInAction(() => queued.set(prompts)));
    vi.mocked(openModal).mockClear();
    const sendNow = page.getByRole('button', { name: 'Send queued prompt 2 now' });
    await act(async () => {
      await sendNow.click();
      await sendNow.click();
    });
    expect(changeQueuePromptOrder).toHaveBeenCalledExactlyOnceWith(['queued-2', 'queued-1']);
    await act(async () => reordered.resolve(ok(undefined)));
    expect(cancelTurn).toHaveBeenCalledExactlyOnceWith('active-turn');

    await act(async () =>
      runInAction(() => {
        currentTurn.set(null);
        backgroundCount.set(1);
      })
    );
    await act(async () => sendNow.click());
    expect(cancelTurn).toHaveBeenCalledTimes(2);
    expect(cancelTurn).toHaveBeenLastCalledWith(null);
    await act(async () => runInAction(() => backgroundCount.set(0)));
    await act(async () => sendNow.click());
    expect.soft(cancelTurn).toHaveBeenCalledTimes(3);
    expect(cancelTurn).toHaveBeenLastCalledWith(null);
    cancelTurn.mockRejectedValueOnce(updateRequired);
    updateHint.mockClear();
    await act(async () => sendNow.click());
    expect(updateHint).toHaveBeenCalledWith(updateRequired.message);
    expect(sendPrompt).not.toHaveBeenCalled();
    updateHint.mockRestore();
    cancelTurn.mockClear();
    await act(async () =>
      runInAction(() => {
        currentTurn.set('replay-turn');
        replaying.set(true);
      })
    );
    await act(async () => sendNow.click());
    expect(cancelTurn).not.toHaveBeenCalled();
    expect(openModal).not.toHaveBeenCalled();
    await expect.element(visibleEditor).toHaveTextContent('Unsent follow-up draft');

    await act(async () => page.getByRole('button', { name: 'Edit queued prompt 2' }).click());
    await editText('Recovered edit');
    const lateSave = deferred<void>();
    editQueuedPrompt.mockImplementationOnce(async () => {
      await lateSave.promise;
      return {
        success: false,
        error: { type: 'invalid_state', message: 'Prompt is no longer queued' },
      };
    });
    await act(async () => save.click());
    // The head was dispatched before the adapter refused it. A fast refusal can
    // return even an optimistic prompt before its transcript echo reaches this view.
    const outstanding = queued.get();
    await act(async () => runInAction(() => queued.set(outstanding.slice(1))));
    store.chatState.session.setPendingPrompt({
      id: original.id,
      text: original.text,
      attachments: [],
    });
    await act(async () => {
      runInAction(() => {
        returned.set(outstanding);
        queued.set([]);
      });
    });
    await expect
      .element(page.getByRole('textbox', { name: 'Edit queued prompt' }))
      .not.toBeInTheDocument();
    await expect.element(visibleEditor).toHaveFocus();
    expect(store.draftText).toBe(
      'Unsent follow-up draft\n\nOriginal queued text\n\nRecovered edit'
    );
    expect(store.draftAttachments.map(({ ref }) => ref.id)).toEqual([attachment.id]);
    expect(store.chatState.session.state.pendingPrompt).toBeNull();
    const editError = vi.spyOn(toast, 'error');
    await act(async () => lateSave.resolve());
    expect(editError).not.toHaveBeenCalled();
    editError.mockRestore();
    expect(deleteQueuedPrompt.mock.calls).toEqual([['queued-1'], ['queued-2']]);
    expect(sendPrompt).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    parent.remove();
    store.dispose();
    context.dispose();
    fixture.store = undefined;
    fixture.context = undefined;
  }
});

it('attaches diff comments only through the mention menu and preserves unsent drafts', async () => {
  await page.viewport(1100, 800);
  fixture.restored = false;
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({ mentionProvider: chatMentionProvider });
  fixture.context = context;
  const drafts = new DraftCommentsStore('task-1');
  fixture.draftComments = drafts;
  const target = { kind: 'working-tree', group: 'disk', path: 'src/app.ts' } as const;
  const firstId = drafts.addComment({ target, lineNumber: 2, content: 'Rename this variable' })!;
  const sendPrompt = vi.fn<AcpLiveSession['sendPrompt']>(async () => ok({ queued: false }));
  const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
  fixture.store = store;
  runInAction(() => {
    store.historyLoading = false;
    // Only the live session boundary is stubbed; the composer and submission path are real.
    store.session = {
      usable: true,
      sessionState: {
        current: () => ({ canSubmit: true, pendingPermissions: [], queuedPrompts: [] }),
      },
      config: { current: () => ({ availableCommands: [] }) },
      usage: { current: () => null },
      mcpServers: { current: () => [] },
      sendPrompt,
      dispose: () => {},
    } as unknown as AcpLiveSession;
  });
  const parent = document.createElement('div');
  parent.style.cssText = 'width:1000px;height:700px;position:relative;font-family:system-ui';
  parent.className = 'emlight';
  document.body.append(parent);
  const root = createRoot(parent);
  const selectComments = async (query: string, count: number) => {
    await act(async () => {
      store.composerModel.clear();
      store.composerModel.focus();
      await userEvent.keyboard(`@${query}`);
    });
    const item = page.getByRole('option', { name: /Diff comments/ });
    await expect.element(item).toBeVisible();
    await expect.element(item).toHaveTextContent(`${count} pending comment`);
    await act(async () => item.click());
    expect(store.draftText).toContain(`@${diffCommentsMention.id}`);
    expect(parent.querySelector(`[data-mention-id="${diffCommentsMention.id}"]`)).not.toBeNull();
  };
  const send = () => act(async () => page.getByRole('button', { name: 'Send message' }).click());
  try {
    await act(async () => root.render(<AcpChatPanel />));
    expect(parent.textContent).not.toContain('diff comment will be attached');
    await selectComments('', 1);
    await act(async () => page.getByRole('button', { name: 'Remove @Diff comments' }).click());
    expect(store.draftText).not.toContain(`@${diffCommentsMention.id}`);
    expect(drafts.count).toBe(1);

    await act(async () => store.setDraftText('Explain these changes'));
    await send();
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    expect(sendPrompt.mock.calls[0]?.[0].hiddenContext).toBeUndefined();
    expect(drafts.count).toBe(1);

    await selectComments('comments', 1);
    sendPrompt.mockResolvedValueOnce({ success: false, error: 'Connection failed' });
    await send();
    await vi.waitFor(() => expect(store.draftText).toContain(`@${diffCommentsMention.id}`));
    expect(sendPrompt.mock.calls[1]?.[0].hiddenContext).toContain('Rename this variable');
    expect(drafts.count).toBe(1);

    const acceptance = deferred<void>();
    sendPrompt.mockImplementationOnce(async () => {
      await acceptance.promise;
      return ok({ queued: false });
    });
    await send();
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(3));
    await act(async () => {
      drafts.updateComment(firstId, 'Edited after send');
      drafts.addComment({ target, lineNumber: 3, content: 'Added after send' });
      acceptance.resolve();
    });
    expect(sendPrompt.mock.calls[2]?.[0].hiddenContext).toContain('Rename this variable');
    expect(sendPrompt.mock.calls[2]?.[0].hiddenContext).not.toContain('Edited after send');
    expect(drafts.count).toBe(2);

    await selectComments('diff', 2);
    await send();
    await vi.waitFor(() => expect(drafts.count).toBe(0));
    expect(sendPrompt.mock.calls[3]?.[0].hiddenContext).toContain('Edited after send');
    expect(sendPrompt.mock.calls[3]?.[0].hiddenContext).toContain('Added after send');
    await act(async () => {
      store.composerModel.focus();
      await userEvent.keyboard('@');
    });
    await expect
      .element(page.getByRole('option', { name: /Diff comments/ }))
      .not.toBeInTheDocument();
  } finally {
    await act(async () => root.unmount());
    store.dispose();
    context.dispose();
    drafts.dispose();
    fixture.draftComments = undefined;
    parent.remove();
  }
});

it('starts a fresh session in place when the saved provider session is missing', async () => {
  await page.viewport(1100, 800);
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  vi.mocked(openModal).mockClear();
  const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
  const retry = vi.spyOn(store, 'retry').mockImplementation(() => {});
  fixture.store = store;
  runInAction(() => {
    store.historyLoading = false;
    store.loadError = {
      kind: 'session_not_found',
      message: 'The agent could not find this saved conversation.',
    };
  });
  const parent = document.createElement('div');
  parent.style.cssText = 'width:1000px;height:700px;position:relative;font-family:system-ui';
  parent.className = 'emlight';
  document.body.append(parent);
  const root = createRoot(parent);
  try {
    await act(async () => root.render(<AcpChatPanel />));
    await expect.element(page.getByRole('button', { name: 'Start fresh session' })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    await act(async () => page.getByRole('button', { name: 'Retry', exact: true }).click());
    expect(retry).toHaveBeenCalledOnce();
    expect(vi.mocked(openModal)).not.toHaveBeenCalled();

    await act(async () => page.getByRole('button', { name: 'Start fresh session' }).click());
    expect(retry).toHaveBeenLastCalledWith({ mode: 'fresh' });
    expect(store.conversationId).toBe('startup-diagnostic');
    expect(openModal).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    store.dispose();
    context.dispose();
    parent.remove();
    vi.mocked(openModal).mockReset();
  }
});

it.each([false, true])(
  'restores the sign-in screen with retained history=%s',
  async (populated) => {
    await page.viewport(1100, 800);
    fixture.restored = populated;
    fixture.providerId = 'droid';
    // Droid receives this fallback CLI login method from the host's metadata builder.
    fixture.agents = [
      {
        id: 'droid',
        name: 'Droid',
        capabilities: {
          auth: {
            kind: 'supported',
            methods: [
              {
                kind: 'cli-login',
                id: 'cli-login',
                name: 'Sign in with Droid',
                args: [],
                description: 'Open droid in a terminal and complete the provider sign-in flow.',
              },
            ],
          },
        },
      },
    ];
    installChatUiRuntime(chatUi);
    const context = chatUi.createChatContext();
    fixture.context = context;
    const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
    fixture.store = store;
    store.setDraftText('Keep this draft');
    if (populated) {
      store.chatState.transcript.history.seed([
        {
          id: 'previous-turn',
          seq: 0,
          initiator: 'user',
          items: [{ kind: 'message', id: 'previous-message', seq: 0, role: 'user', text: 'Hello' }],
        },
      ]);
      runInAction(() => {
        store.messageCount = 1;
      });
    }
    const retry = vi.spyOn(store, 'retry').mockImplementation(() => {
      runInAction(() => {
        store.loadError = null;
      });
    });
    const parent = document.createElement('div');
    parent.style.cssText = 'width:1000px;height:700px;position:relative;font-family:system-ui';
    parent.className = 'emlight';
    const css = document.createElement('style');
    css.textContent =
      '.relative {position:relative}.absolute {position:absolute}.h-full {height:100%}.overflow-hidden {overflow:hidden}.inset-0 {inset:0}.pointer-events-auto {pointer-events:auto}';
    document.head.append(css);
    document.body.append(parent);
    const root = createRoot(parent);
    try {
      await act(async () => root.render(<AcpChatPanel />));
      await vi.waitFor(() =>
        expect(parent.querySelector('[contenteditable="true"]')).not.toBeNull()
      );
      await act(async () => {
        runInAction(() => {
          store.loadError = {
            kind: 'auth_required',
            message: 'Authentication required: Click the Login button to authenticate.',
          };
        });
      });
      await expect.element(page.getByText('Droid needs you to sign in.')).toBeVisible();
      await expect
        .element(page.getByText('Open droid in a terminal and complete the provider sign-in flow.'))
        .toBeVisible();
      expect(parent.querySelector('[contenteditable="true"]')).toBeNull();
      expect(store.draftText).toBe('Keep this draft');
      vi.mocked(openModal).mockResolvedValueOnce({
        success: false,
        error: { type: 'modal_dismissed', reason: 'explicit' },
      });
      await act(async () => page.getByRole('button', { name: 'Sign in', exact: true }).click());
      expect(openModal).toHaveBeenLastCalledWith('agentSignInModal', {
        providerId: 'droid',
        methodId: 'cli-login',
        providerName: 'Droid',
        host: { type: 'local', id: 'local' },
      });
      expect(retry).not.toHaveBeenCalled();
      const authError = store.loadError;
      await act(async () => page.getByRole('button', { name: 'Retry', exact: true }).click());
      expect(retry).toHaveBeenCalledOnce();
      await act(async () =>
        runInAction(() => {
          store.loadError = authError;
        })
      );
      vi.mocked(openModal).mockResolvedValueOnce({ success: true, data: undefined });
      await act(async () => page.getByRole('button', { name: 'Sign in', exact: true }).click());
      await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(2));
      await vi.waitFor(() =>
        expect(parent.querySelector('[contenteditable="true"]')).not.toBeNull()
      );
      expect(store.draftText).toBe('Keep this draft');
      if (populated) {
        expect(store.chatState.transcript.state.displayTurns).toHaveLength(1);
        expect(parent.textContent).toContain('Hello');
      }
    } finally {
      await act(async () => root.unmount());
      store.dispose();
      context.dispose();
      parent.remove();
      css.remove();
      fixture.providerId = 'codex';
      fixture.restored = false;
      fixture.agents = [];
      vi.mocked(openModal).mockReset();
    }
  }
);
it('restores caret, viewport and undo/redo across conversation and non-chat tab switches', async () => {
  await page.viewport(1100, 800);
  fixture.restored = false;
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  const a = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
  const b = new AcpChatStore('second-conversation', 'project-1', 'task-1');
  runInAction(() => {
    b.historyKnown = true;
  });
  a.setDraftText(
    Array.from({ length: 60 }, (_, i) => `Line ${i}: a long draft to preserve`).join('\n')
  );
  b.setDraftText('Independent draft B');
  const active = observable.box<AcpChatStore | null>(a, { deep: false });
  fixture.pane = {
    get resolvedTabs() {
      const store = active.get();
      return store ? [{ isActive: true, kind: 'acp-chat', resource: { store } }] : [];
    },
  };
  const parent = document.createElement('div');
  parent.style.cssText = 'width:1000px;height:700px;position:relative;font-family:system-ui';
  parent.className = 'emlight';
  const css = document.createElement('style');
  css.textContent =
    '.relative {position:relative}.absolute {position:absolute}.h-full {height:100%}.overflow-hidden {overflow:hidden}.inset-0 {inset:0}';
  document.head.append(css);
  document.body.append(parent);
  const root = createRoot(parent);
  type Editor = ReturnType<PromptEditorModel['attach']>['editor'];
  const input = () =>
    parent.querySelector<
      HTMLElement & {
        editor: Editor;
      }
    >('[data-testid="prompt-editor"]')!;
  const viewport = () => {
    let element = input().parentElement!;
    while (getComputedStyle(element).overflowY !== 'auto') element = element.parentElement!;
    return element;
  };
  async function switchTo(store: AcpChatStore | null) {
    await act(async () => runInAction(() => active.set(store)));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  try {
    await act(async () => root.render(<AcpChatPanel />));
    await vi.waitFor(() => expect(input()).not.toBeNull());
    const editor = input().editor;
    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.focus();
    });
    await act(async () => userEvent.keyboard(' final edit'));
    const text = a.draftText;
    const selection = editor.state.selection.toJSON();
    viewport().scrollTop = viewport().scrollHeight;
    const bottom = viewport().scrollTop;
    expect(bottom).toBeGreaterThan(500);
    await switchTo(b);
    expect(input().textContent).toBe('Independent draft B');
    expect(editor.isDestroyed).toBe(true);
    expect(editor.options.element).toBeNull();
    await act(async () => userEvent.keyboard('B edit'));
    const draftB = b.draftText;
    await switchTo(a);
    expect(input().editor === editor).toBe(true);
    expect(document.activeElement === input()).toBe(true);
    expect(editor.state.selection.toJSON()).toEqual(selection);
    expect(viewport().scrollTop).toBe(bottom);
    // Exercise the actual keyboard shortcut, not a history command invoked by the test.
    const modifier = /Mac/.test(navigator.platform) ? 'Meta' : 'Control';
    await act(async () => userEvent.keyboard(`{${modifier}>}z{/${modifier}}`));
    expect(a.draftText).not.toBe(text);
    expect(b.draftText).toBe(draftB);
    await switchTo(b);
    await switchTo(a);
    await act(async () => userEvent.keyboard(`{${modifier}>}{Shift>}z{/Shift}{/${modifier}}`));
    expect(a.draftText).toBe(text);
    // A backward range and an intentionally scrolled-away caret are both view state.
    await act(async () => editor.commands.setTextSelection({ from: 120, to: 20 }));
    const range = editor.state.selection.toJSON();
    viewport().scrollTop = 300;
    await switchTo(null);
    expect(input()).toBeNull();
    await switchTo(a);
    expect(editor.state.selection.toJSON()).toEqual(range);
    expect(viewport().scrollTop).toBe(300);
    expect(document.activeElement === input()).toBe(true);
  } finally {
    await act(async () => root.unmount());
    const releaseA = vi.spyOn(a.composerModel, 'dispose');
    const releaseB = vi.spyOn(b.composerModel, 'dispose');
    a.dispose();
    b.dispose();
    expect(releaseA).toHaveBeenCalledOnce();
    expect(releaseB).toHaveBeenCalledOnce();
    fixture.pane = undefined;
    context.dispose();
    parent.remove();
    css.remove();
  }
});
it.each([
  { restored: false, populated: false },
  { restored: true, populated: false },
  { restored: true, populated: true },
  { restored: false, populated: false, controls: false },
  { restored: false, populated: false, cached: true },
])('keeps startup layout stable (%j)', async (scenario) => {
  const { restored, populated, controls = true, cached = false } = scenario;
  await page.viewport(1100, 800);
  fixture.restored = restored;
  if (cached) {
    fixture.savedOptions = { model: 'cached-model', effort: 'medium', mode: 'ask', fast: true };
    fixture.settings = {
      ...emptyProviderSettings,
      acp: { version: '1', options: { model: 'another-conversations-choice' } },
      catalogs: [
        [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'another-conversations-choice',
            options: [{ value: 'cached-model', name: 'Cached model' }],
          },
          {
            id: 'effort',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
          },
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'full',
            options: [
              { value: 'ask', name: 'Ask permissions' },
              { value: 'full', name: 'Full access' },
            ],
          },
          { id: 'fast', name: 'Fast mode', type: 'boolean', currentValue: false },
        ],
      ],
    };
  }
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext();
  fixture.context = context;
  const state = cell<SessionState>({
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
  });
  const config = cell<SessionConfigState>({
    availableCommands: [],
  });
  const usage = { contextUsed: 2_500, contextSize: 10_000, cost: null };
  const setOption = vi.fn(async () => ok({ reapplyFailures: [] }));
  const mcpServers = cell<SessionMcpServer[]>([{ name: 'docs', transport: 'http' }]);
  const contract = defineContract({
    acp: defineContract({
      attach: conversationsContract.acp.attach,
      startSession: conversationsContract.acp.startSession,
      session: conversationsContract.acp.session,
      loadHistory: conversationsContract.acp.loadHistory,
      setOption: conversationsContract.acp.setOption,
    }),
  });
  const session = expose(contract.acp.session, {
    state,
    config,
    usage: cell(usage),
    plan: cell(null),
    agents: cell([]),
    terminals: cell([]),
    mcpServers,
  });
  const historyGate = deferred<void>();
  const userTurn: TranscriptTurn = {
    id: 'user-turn',
    seq: 0,
    initiator: 'user',
    items: [{ kind: 'message', id: 'user-message', seq: 0, role: 'user', text: 'Hello' }],
  };
  const loadHistory = vi.fn(async () => {
    await historyGate.promise;
    return ok(availableHistory(populated ? [userTurn] : []));
  });
  const hub = createWireSessionHub(
    createController(
      contract,
      {
        acp: {
          attach: async () => ok({ sessionId: 'session-1' }),
          startSession: async () => ok({ sessionId: 'session-1' }),
          session,
          loadHistory,
          setOption,
        },
      },
      { validate: 'full' }
    )
  );
  const pair = memoryTransportPair();
  hub.open('startup-layout', pair.right);
  const connection = connect(pair.left);
  fixture.client = client(contract, connection);
  const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
  fixture.store = store;
  const parent = document.createElement('div');
  parent.style.cssText = 'width:1000px;height:700px;position:relative;font-family:system-ui';
  parent.className = 'emlight';
  const css = document.createElement('style');
  css.textContent =
    '.relative {position:relative}.absolute {position:absolute}.h-full {height:100%}.overflow-hidden {overflow:hidden}.inset-0 {inset:0}';
  document.head.append(css);
  document.body.append(parent);
  const root = createRoot(parent);
  const editor = () => parent.querySelector<HTMLElement>('[contenteditable="true"]');
  const editorY = () => editor()!.getBoundingClientRect().top - parent.getBoundingClientRect().top;
  let initialEditorY: number | undefined;
  try {
    await act(async () => root.render(<AcpChatPanel />));
    if (cached) {
      const trigger = page.getByRole('button', { name: 'Cached model Medium' });
      await expect.element(trigger).toHaveAttribute('aria-description', 'Codex, Fast');
      await expect
        .element(page.getByRole('combobox', { name: 'Access mode' }))
        .not.toBeInTheDocument();
      await expect.element(page.getByRole('button', { name: 'Fast mode' })).not.toBeInTheDocument();
      await act(async () => trigger.click());
      const access = page.getByRole('combobox', { name: 'Access mode' });
      await expect.element(access).toHaveTextContent('Ask permissions');
      await expect.element(access).toBeDisabled();
      await expect.element(page.getByRole('option', { name: 'Cached model' })).toBeDisabled();
      await expect.element(page.getByRole('button', { name: 'Fast mode' })).toBeDisabled();
      await expect
        .element(page.getByRole('button', { name: 'Fast mode' }))
        .toHaveAttribute('aria-pressed', 'true');
      await act(async () => userEvent.keyboard('{Escape}'));
      await expect.element(trigger).toHaveFocus();
      expect(setOption).not.toHaveBeenCalled();
    }
    if (!restored) {
      await vi.waitFor(() => expect(editor()).not.toBeNull());
      expect(editorY()).toBeLessThan(450);
      initialEditorY = editorY();
      expect(parent.textContent).toContain('What are we building today?');
    }
    store.bootstrap();
    await vi.waitFor(() => expect(loadHistory).toHaveBeenCalledOnce());
    expect(store.historyLoading).toBe(true);
    if (restored) {
      expect(editor()).toBeNull();
      expect(parent.textContent).toContain('Loading chat...');
    } else {
      expect(store.isEmpty).toBe(true);
      expect(editorY()).toBeLessThan(450);
      expect(parent.textContent).not.toContain('Loading controls');
      if (!cached) {
        await expect.element(page.getByRole('button', { name: 'Model settings' })).toBeDisabled();
      }
    }
    if (controls)
      config.set({
        options: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'test-model',
            options: [{ value: 'test-model', name: 'Diagnostic Model' }],
          },
          {
            id: 'mode',
            name: 'Mode',
            category: 'mode',
            type: 'select',
            currentValue: 'full',
            options: [
              { value: 'ask', name: 'Ask permissions' },
              { value: 'full', name: 'Full access' },
            ],
          },
          { id: 'fast', name: 'Fast mode', type: 'boolean', currentValue: false },
        ],
        configuredOptions: { model: 'test-model', mode: 'full' },
        availableCommands: [],
      });
    flushStateTurn();
    if (!restored && controls) {
      await vi.waitFor(() => expect(parent.textContent).toContain('Diagnostic Model'));
      expect(editorY()).toBeLessThan(450);
      if (cached) {
        expect(parent.textContent).not.toContain('Cached model');
        const trigger = page.getByRole('button', { name: 'Diagnostic Model' });
        await act(async () => trigger.click());
        const access = page.getByRole('combobox', { name: 'Access mode' });
        await expect.element(access).toHaveTextContent('Full access');
        await act(async () => access.click());
        await act(async () => page.getByRole('option', { name: 'Ask permissions' }).click());
        await vi.waitFor(() =>
          expect(setOption).toHaveBeenCalledWith(
            { conversationId: 'startup-diagnostic', configId: 'mode', value: 'ask' },
            expect.anything()
          )
        );
        await expect.element(access).toHaveTextContent('Full access');
        // Revalidation can briefly withdraw config; keep this conversation's last live controls.
        config.set({ availableCommands: [] });
        flushStateTurn();
        await vi.waitFor(() => expect(store.canSetOptions).toBe(false));
        await expect.element(access).toBeDisabled();
        expect(parent.textContent).not.toContain('Cached model');
        config.set({ availableCommands: [], options: [] });
        flushStateTurn();
        await vi.waitFor(() => expect(store.providerOptions).toEqual([]));
        expect(parent.textContent).not.toContain('Diagnostic Model');
        expect(parent.textContent).not.toContain('Cached model');
        await expect.element(page.getByRole('button', { name: 'Model settings' })).toBeDisabled();
      }
    }
    historyGate.resolve();
    await vi.waitFor(() => expect(store.historyLoading).toBe(false));
    await vi.waitFor(() => expect(store.isEmpty).toBe(!populated));
    await vi.waitFor(() => expect(editor()).not.toBeNull());
    await vi.waitFor(() => expect(store.usage).toEqual(usage));
    await expect
      .element(page.getByRole('button', { name: /Context window/ }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Add attachment' })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Send message' })).toBeVisible();
    if (populated) expect(editorY()).toBeGreaterThan(500);
    else expect(editorY()).toBeLessThan(450);
    if (initialEditorY !== undefined) expect(editorY()).toBeCloseTo(initialEditorY, 1);
    const originalEditor = editor();
    const originalY = editorY();
    const mcpTrigger = parent.querySelector<HTMLElement>('[aria-label="1 session MCP server"]')!;
    const mcpWidth = mcpTrigger.getBoundingClientRect().width;
    const mcpColor = getComputedStyle(mcpTrigger).color;
    mcpServers.set([{ name: 'docs', transport: 'http', startupError: 'Connection refused' }]);
    flushStateTurn();
    await vi.waitFor(() =>
      expect(
        parent.querySelector('[aria-label="1 session MCP server, 1 startup failure"]')
      ).not.toBeNull()
    );
    expect(store.isEmpty).toBe(!populated);
    expect(editor()).toBe(originalEditor);
    expect(editorY()).toBeCloseTo(originalY, 1);
    expect(mcpTrigger.getBoundingClientRect().width).toBeCloseTo(mcpWidth, 1);
    expect(getComputedStyle(mcpTrigger).color).not.toBe(mcpColor);
    expect(getComputedStyle(mcpTrigger.querySelector('svg')!).color).toBe(
      getComputedStyle(mcpTrigger).color
    );
    expect(mcpTrigger.querySelectorAll('svg')).toHaveLength(1);
    if (populated) expect(editorY()).toBeGreaterThan(500);
    else expect(editorY()).toBeLessThan(450);
    expect(parent.textContent).not.toContain('Loading controls');
    if (!restored) {
      await page.getByRole('button', { name: '1 session MCP server, 1 startup failure' }).click();
      expect(document.body.textContent).not.toContain('Connection refused');
      await page.getByRole('button', { name: 'docs startup error' }).hover();
      await vi.waitFor(() => expect(document.body.textContent).toContain('Connection refused'));
      await page.getByRole('tooltip').hover();
      expect(page.getByRole('tooltip').element().textContent).toBe('Connection refused');
      const info = page
        .getByRole('button', { name: 'docs startup error' })
        .element() as HTMLElement;
      const row = info.parentElement!.parentElement!;
      const nameBounds = row.querySelector('span')!.getBoundingClientRect();
      const infoBounds = info.getBoundingClientRect();
      const transportBounds = row.querySelector('[data-failed]')!.getBoundingClientRect();
      expect(infoBounds.left).toBeGreaterThanOrEqual(nameBounds.right);
      expect(infoBounds.left - nameBounds.right).toBeLessThanOrEqual(8);
      expect(transportBounds.left).toBeGreaterThanOrEqual(infoBounds.right);
      expect(getComputedStyle(row.querySelector('[data-failed]')!).color).toBe(
        getComputedStyle(row.querySelector('span')!).color
      );
      // Focus is still on the MCP trigger, so Escape closes the whole popover. Wait for it to
      // unmount: focusing a row during its exit animation only works when the next step is fast.
      await userEvent.keyboard('{Escape}');
      await vi.waitFor(() =>
        expect(
          document.querySelector('[role="dialog"][aria-label="Session MCP servers"]')
        ).toBeNull()
      );
      expect(info.isConnected).toBe(false);
      await page.getByRole('button', { name: '1 session MCP server, 1 startup failure' }).click();
      const reopenedInfo = await vi.waitFor(
        () => page.getByRole('button', { name: 'docs startup error' }).element() as HTMLElement
      );
      await userEvent.keyboard('{Tab}');
      reopenedInfo.focus();
      await vi.waitFor(() =>
        expect(page.getByRole('tooltip').element().textContent).toBe('Connection refused')
      );
      await page.getByRole('button', { name: '1 session MCP server, 1 startup failure' }).click();
    }
    if (!populated) {
      state.set({ ...peek(state), transcript: transcriptSnapshot(userTurn) });
      flushStateTurn();
      await vi.waitFor(() => expect(store.isEmpty).toBe(false));
      await vi.waitFor(() => expect(editorY()).toBeGreaterThan(500));
      expect(parent.textContent).not.toContain('What are we building today?');
      expect(editor()).toBe(originalEditor);
    }
  } finally {
    fixture.savedOptions = {};
    fixture.settings = undefined;
    historyGate.resolve();
    await act(async () => root.unmount());
    store.dispose();
    connection.dispose();
    await hub.dispose();
    await session.dispose();
    context.dispose();
    parent.remove();
    css.remove();
  }
});
it.each([
  'history',
  'config',
  'usage',
  'plan',
  'terminals',
  'mcpServers',
  'mcp-acquisition',
  'mcp-failure',
] as const)(
  'shows the initial live turn while %s is still loading, without requiring another chunk',
  async (delayed) => {
    fixture.restored = true;
    installChatUiRuntime(chatUi);
    const context = chatUi.createChatContext();
    fixture.context = context;
    const current: TranscriptTurn = {
      id: 'current',
      seq: 0,
      initiator: 'user',
      items: [
        { kind: 'message', id: 'current-user', seq: 0, role: 'user', text: 'My current request' },
        {
          kind: 'message',
          id: 'current-answer',
          seq: 1,
          role: 'assistant',
          text: 'Work currently in progress',
        },
      ],
    };
    const position = {
      generation: 'current-generation',
      historyRevision: 0,
      lastCommittedTurnSeq: null,
    };
    const state = cell<SessionState>({
      lifecycle: 'working',
      activeTurnId: 'control-turn',
      pendingPermissions: [],
      lastStopReason: null,
      lastTurnErrored: false,
      queuedPrompts: [],
      agentTurnActive: false,
      backgroundAgentCount: 0,
      isGenerating: true,
      canSubmit: true,
      canCancel: true,
      transcript: { ...position, activeTurn: current },
    });
    const configValue: SessionConfigState = {
      availableCommands: [],
      options: [],
    };
    const states = {
      config: cell<SessionConfigState | undefined>(configValue),
      usage: cell<SessionUsage | null | undefined>(null),
      plan: cell<PlanState | null | undefined>(null),
      terminals: cell<TerminalState[] | undefined>([]),
      mcpServers: cell<SessionMcpServer[] | undefined>([]),
    };
    if (delayed !== 'history' && delayed !== 'mcp-acquisition' && delayed !== 'mcp-failure')
      states[delayed].set(undefined);
    const contract = defineContract({
      acp: defineContract({
        attach: conversationsContract.acp.attach,
        startSession: conversationsContract.acp.startSession,
        session: conversationsContract.acp.session,
        loadHistory: conversationsContract.acp.loadHistory,
      }),
    });
    const gate = deferred<void>();
    const session = expose(contract.acp.session, {
      ...states,
      state,
      agents: cell([]),
      mcpServers:
        delayed === 'mcp-acquisition' || delayed === 'mcp-failure'
          ? async () => {
              await gate.promise;
              if (delayed === 'mcp-failure') throw new Error('MCP metadata unavailable');
              return states.mcpServers;
            }
          : states.mcpServers,
    });
    const loadHistory = vi.fn(async () => {
      if (delayed === 'history') await gate.promise;
      return ok({
        kind: 'available' as const,
        turns: [],
        nextCursor: null,
        position,
        coverage: { fromSeq: null, beforeSeq: null },
      });
    });
    const hub = createWireSessionHub(
      createController(
        contract,
        {
          acp: {
            attach: async () => ok({ sessionId: 'session-1' }),
            startSession: async () => ok({ sessionId: 'session-1' }),
            session,
            loadHistory,
          },
        },
        { validate: 'full' }
      )
    );
    const pair = memoryTransportPair();
    hub.open('live-readiness', pair.right);
    const connection = connect(pair.left);
    fixture.client = client(contract, connection);
    const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
    fixture.store = store;
    const parent = document.createElement('div');
    parent.style.cssText = 'width:1000px;height:700px;position:relative';
    document.body.append(parent);
    const root = createRoot(parent);
    try {
      await act(async () => root.render(<AcpChatPanel />));
      store.bootstrap();
      await vi.waitFor(() => expect(store.messageCount).toBe(2));
      await vi.waitFor(() => expect(parent.textContent).toContain('Work currently in progress'));
      await vi.waitFor(() => expect(parent.textContent).not.toContain('Loading chat...'));
      expect(store.session?.usable).toBe(true);
      expect(parent.querySelector('[contenteditable="true"]')).not.toBeNull();
      if (delayed === 'history') expect(store.historyLoading).toBe(true);
      gate.resolve();
      states.config.set(configValue);
      states.usage.set(null);
      states.plan.set(null);
      states.terminals.set([]);
      states.mcpServers.set([]);
      flushStateTurn();
      await vi.waitFor(() => expect(store.historyLoading).toBe(false));
      expect(store.loadError).toBeNull();
      expect(store.messageCount).toBe(2);
    } finally {
      gate.resolve();
      await act(async () => root.unmount());
      store.dispose();
      connection.dispose();
      await hub.dispose();
      await session.dispose();
      context.dispose();
      parent.remove();
    }
  }
);

// Guards 14708a6487 (#3142): while the chat recovers (its live session is not usable), files
// dropped on the composer must not be uploaded into the dead session.
it('ignores files dropped on the composer until the live session is usable again', async () => {
  await page.viewport(1100, 800);
  Object.assign(fixture, {
    restored: false,
    providerId: 'codex',
    savedOptions: {},
    settings: undefined,
    agents: [],
    pane: undefined,
    draftComments: undefined,
  });
  installChatUiRuntime(chatUi);
  const context = chatUi.createChatContext({ mentionProvider: chatMentionProvider });
  fixture.context = context;
  const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
  fixture.store = store;
  const usable = observable.box(false);
  const upload = vi.spyOn(store, 'uploadAttachment').mockResolvedValue({
    id: 'att-1',
    name: 'notes.txt',
    mimeType: 'text/plain',
    targetPath: '/workspace/notes.txt',
    pathStyle: 'posix',
  });
  runInAction(() => {
    store.historyLoading = false;
    store.session = {
      get usable() {
        return usable.get();
      },
      sessionState: {
        current: () => ({ canSubmit: true, pendingPermissions: [], queuedPrompts: [] }),
      },
      config: { current: () => ({ availableCommands: [] }) },
      usage: { current: () => null },
      mcpServers: { current: () => [] },
      sendPrompt: vi.fn(async () => ok({ queued: false })),
      dispose: () => {},
    } as unknown as AcpLiveSession;
  });
  const parent = document.createElement('div');
  parent.style.cssText = 'width:1000px;height:700px;position:relative;font-family:system-ui';
  parent.className = 'emlight';
  document.body.append(parent);
  const root = createRoot(parent);
  const drop = () =>
    act(async () => {
      const target = parent.querySelector('.prompt-editor-content');
      expect(target).not.toBeNull();
      const data = new DataTransfer();
      data.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
      target!.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })
      );
    });
  try {
    await act(async () => root.render(<AcpChatPanel />));
    await drop();
    await act(async () => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
    expect(upload).not.toHaveBeenCalled();

    await act(async () => runInAction(() => usable.set(true)));
    await drop();
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  } finally {
    await act(async () => root.unmount());
    store.dispose();
    context.dispose();
    parent.remove();
  }
});

it.each(['drop', 'paste'] as const)(
  'reports an unsupported image by what happened to it: %s',
  async (action) => {
    await page.viewport(1100, 800);
    Object.assign(fixture, {
      restored: false,
      providerId: 'codex',
      savedOptions: {},
      settings: undefined,
      agents: [],
      pane: undefined,
      draftComments: undefined,
    });
    installChatUiRuntime(chatUi);
    const context = chatUi.createChatContext({ mentionProvider: chatMentionProvider });
    fixture.context = context;
    const store = new AcpChatStore('startup-diagnostic', 'project-1', 'task-1');
    fixture.store = store;
    const upload = vi.spyOn(store, 'uploadAttachment').mockResolvedValue({
      id: 'att-1',
      name: 'logo.svg',
      mimeType: 'image/svg+xml',
      targetPath: '/workspace/logo.svg',
      pathStyle: 'posix',
    });
    runInAction(() => {
      store.historyLoading = false;
      store.session = {
        usable: true,
        sessionState: {
          current: () => ({ canSubmit: true, pendingPermissions: [], queuedPrompts: [] }),
        },
        config: { current: () => ({ availableCommands: [] }) },
        usage: { current: () => null },
        mcpServers: { current: () => [] },
        sendPrompt: vi.fn(async () => ok({ queued: false })),
        dispose: () => {},
      } as unknown as AcpLiveSession;
    });
    const parent = document.createElement('div');
    parent.style.cssText = 'width:1000px;height:700px;position:relative;font-family:system-ui';
    parent.className = 'emlight';
    document.body.append(parent);
    const root = createRoot(parent);
    const errorToast = vi.spyOn(toast, 'error').mockImplementation(() => 'error');
    const infoToast = vi.spyOn(toast, 'info').mockImplementation(() => 'info');
    try {
      await act(async () => root.render(<AcpChatPanel />));
      await act(async () => {
        const data = new DataTransfer();
        data.items.add(new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }));
        const init = { bubbles: true, cancelable: true };
        parent
          .querySelector('.prompt-editor-content')!
          .dispatchEvent(
            action === 'drop'
              ? new DragEvent('drop', { ...init, dataTransfer: data })
              : new ClipboardEvent('paste', { ...init, clipboardData: data })
          );
      });
      if (action === 'drop') {
        await vi.waitFor(() =>
          expect(infoToast).toHaveBeenCalledWith('Image attached as a file', {
            description: 'logo.svg is not a PNG, JPEG, GIF, or WebP image.',
          })
        );
        expect(errorToast).not.toHaveBeenCalled();
        expect(upload).toHaveBeenCalledOnce();
        expect(store.draftText.match(/\/workspace\/logo\.svg/g)).toHaveLength(1);
      } else {
        await vi.waitFor(() =>
          expect(errorToast).toHaveBeenCalledWith('Unsupported image format', expect.anything())
        );
        expect(upload).not.toHaveBeenCalled();
      }
    } finally {
      errorToast.mockRestore();
      infoToast.mockRestore();
      await act(async () => root.unmount());
      store.dispose();
      context.dispose();
      parent.remove();
    }
  }
);
