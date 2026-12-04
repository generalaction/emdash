// @vitest-environment jsdom
// Law: for every conversation type, existing layout and order in which the click, the task view
// and the conversation list become ready, opening a notification leaves exactly one tab for the
// conversation, of the kind its type renders in, active and pinned in the focused pane.
//
// Guards:
// - 4e3ed0c69a (#3259) an ACP conversation opened as a terminal 'conversation' tab when the task
//   was ready before its conversation list had loaded.
import fc from 'fast-check';
import { observable, runInAction } from 'mobx';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConversationType } from '@core/primitives/conversations/api';
import { runNotificationOpenHandler } from '@core/primitives/notifications/browser/open-handlers';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { useRegisterNotificationOpenHandlers } from './notification-open-handlers';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  getTaskComposition: vi.fn(),
  getConversations: vi.fn(),
}));

vi.mock('@core/primitives/navigation/browser/navigation-hooks', () => ({
  useNavigate: () => ({ navigate: mocks.navigate }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  getTaskComposition: mocks.getTaskComposition,
}));
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: { get: mocks.getConversations },
}));
vi.mock('@core/features/updates/contributions/app-stores', () => ({
  getUpdateStore: () => ({ install: vi.fn() }),
}));

/** The tab kind each conversation type renders in. */
const TAB_KIND: Record<'acp' | 'pty', 'acp-chat' | 'conversation'> = {
  acp: 'acp-chat',
  pty: 'conversation',
};
const CONVERSATION_ID = 'target-conversation';

function createLayout(): PaneLayoutStore {
  const registry = createTabRegistry(
    (['acp-chat', 'conversation'] as const).map((kind) => ({
      kind,
      mount: 'single' as const,
      resourceKey: (state: { conversationId: string }) => state.conversationId,
      initialize: () => ({ dispose() {} }),
      dispose() {},
      TabBarItem: () => null,
      TabBarItemDragPreview: () => null,
      TabContent: () => null,
    }))
  );
  return new PaneLayoutStore(registry, { viewId: 'task' });
}

function NotificationHandlers() {
  useRegisterNotificationOpenHandlers();
  return null;
}

const composition = observable.box<{ paneLayout: PaneLayoutStore } | undefined>(undefined, {
  deep: false,
});
const conversations = observable.map<string, { data: { type: ConversationType } }>();
let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.getTaskComposition.mockImplementation(() => composition.get());
  mocks.getConversations.mockImplementation(() => ({ conversations }));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(createElement(NotificationHandlers)));
});

afterAll(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type Step = 'click' | 'taskReady' | 'conversationLoaded';

describe('notification open laws', () => {
  it('for every conversation type, existing layout and order in which the task view and its conversation list become ready, opening a notification leaves exactly one tab for the conversation, of its type, active in the focused pane', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('acp' as const, 'pty' as const),
        // Where the conversation is already open: nowhere, or in pane 0/1 as a (preview) tab.
        fc.option(fc.record({ pane: fc.nat({ max: 1 }), preview: fc.boolean() }), {
          nil: undefined,
        }),
        fc.boolean(),
        fc.shuffledSubarray(['click', 'taskReady', 'conversationLoaded'] as Step[], {
          minLength: 3,
          maxLength: 3,
        }),
        (type, existing, splitFirst, steps) => {
          const layout = createLayout();
          runInAction(() => {
            composition.set(undefined);
            conversations.clear();
          });
          try {
            const kind = TAB_KIND[type];
            layout.open('conversation', { conversationId: 'other-conversation' });
            if (splitFirst)
              layout.open('acp-chat', { conversationId: 'side' }, { target: 'right' });
            if (existing) {
              const pane = layout.groups[existing.pane % layout.groups.length];
              layout.open(
                kind,
                { conversationId: CONVERSATION_ID },
                { preview: existing.preview, target: { paneId: pane.paneId } }
              );
              layout.setActiveGroup(layout.groups[0].paneId);
              layout.focusedPane.setActiveTab(layout.focusedPane.tabOrder[0]);
            }

            for (const step of steps) {
              if (step === 'click') {
                runNotificationOpenHandler(
                  {
                    kind: 'task',
                    projectId: 'project-1',
                    taskId: 'task-1',
                    conversationId: CONVERSATION_ID,
                  },
                  'notification-1'
                );
              } else if (step === 'taskReady') {
                runInAction(() => composition.set({ paneLayout: layout }));
              } else {
                runInAction(() => conversations.set(CONVERSATION_ID, { data: { type } }));
              }
            }

            const tabs = layout.groups.flatMap(({ pane }) =>
              [...pane.entries.values()].filter(
                (entry) =>
                  (entry.state as { conversationId?: string }).conversationId === CONVERSATION_ID
              )
            );
            expect(tabs.map((entry) => entry.kind)).toEqual([kind]);
            const active = layout.focusedPane.activeEntry;
            expect(active?.kind).toBe(kind);
            expect(active?.state).toMatchObject({ conversationId: CONVERSATION_ID });
            expect(active?.isPreview).toBe(false);
          } finally {
            layout.dispose();
          }
        }
      )
    );
  });
});
