// Law: for every pane holding chats, subagent tabs of those chats and files, in any order,
// "close others" on any tab leaves exactly that tab open, even when the kept tab is a subagent
// whose own chat is among the tabs being closed.
//
// Guards no shipped fix. 52a4e5780a (keep the kept subagent tab when its chat closes) corrected
// ef119da5a2, an earlier commit of the same PR (#3510), before it merged, so it is not claimed;
// the property checks the behaviour #3510 shipped. It builds the risky case (a chat and one of
// its subagents) on every run, which the model-based subagent-pane-layout property reaches only
// on some seeds.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { closeSubagentTabsIn } from '@core/features/conversations/browser/acp/acp-subagent-tabs';
import type { TabResource } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';

vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  getTaskComposition: () => undefined,
}));

function createLayout(): PaneLayoutStore {
  // The chat's onClose needs the layout it lives in, which is built after the registry.
  const holder: { layout?: PaneLayoutStore } = {};
  // `store.conversationId` is how closeSubagentTabsIn recognises a subagent's chat.
  const resource = (
    onClose?: TabResource['onClose'],
    conversationId?: string
  ): TabResource & { store: { conversationId?: string } } => ({
    store: { conversationId },
    onClose,
    dispose() {},
  });
  const registry = createTabRegistry([
    {
      kind: 'acp-chat',
      mount: 'single',
      resourceKey: (state: { conversationId: string }) => state.conversationId,
      initialize: (entry: { state: { conversationId: string } }) =>
        resource((context) =>
          closeSubagentTabsIn(holder.layout!, entry.state.conversationId, context?.keptTabId)
        ),
      dispose() {},
      TabBarItem: () => null,
      TabBarItemDragPreview: () => null,
      TabContent: () => null,
    },
    {
      kind: 'acp-subagent',
      mount: 'single',
      resourceKey: (state: { conversationId: string; sessionId: string }) =>
        `${state.conversationId}:${state.sessionId}`,
      initialize: (entry: { state: { conversationId: string } }) =>
        resource(undefined, entry.state.conversationId),
      dispose() {},
      TabBarItem: () => null,
      TabBarItemDragPreview: () => null,
      TabContent: () => null,
    },
    {
      kind: 'file',
      resourceKey: (state: { path: string }) => state.path,
      initialize: () => resource(),
      dispose() {},
      TabBarItem: () => null,
      TabBarItemDragPreview: () => null,
      TabContent: () => null,
    },
  ]);
  holder.layout = new PaneLayoutStore(registry, { viewId: 'close-others' });
  return holder.layout;
}

type Open =
  | { kind: 'acp-chat'; args: { conversationId: string } }
  | { kind: 'acp-subagent'; args: { conversationId: string; sessionId: string } }
  | { kind: 'file'; args: { path: string } };

const conversation = fc.constantFrom('c1', 'c2', 'c3');
const opens: fc.Arbitrary<Open[]> = fc
  .tuple(
    // At least one chat with at least one of its subagents, so the risky case always exists.
    fc.record({ conversationId: conversation, sessionId: fc.constantFrom('s1', 's2') }),
    fc.array(
      fc.oneof(
        conversation.map((conversationId): Open => ({
          kind: 'acp-chat',
          args: { conversationId },
        })),
        fc
          .record({ conversationId: conversation, sessionId: fc.constantFrom('s1', 's2') })
          .map((args): Open => ({ kind: 'acp-subagent', args })),
        fc.constantFrom('a.ts', 'b.ts').map((path): Open => ({ kind: 'file', args: { path } }))
      ),
      { maxLength: 6 }
    )
  )
  .chain(([sub, rest]) =>
    fc.shuffledSubarray(
      [
        { kind: 'acp-chat', args: { conversationId: sub.conversationId } } as Open,
        { kind: 'acp-subagent', args: sub } as Open,
        ...rest,
      ],
      { minLength: rest.length + 2 }
    )
  );

describe('close others with subagent tabs (property)', () => {
  it('for every pane of chats, subagents and files, close others on any tab keeps exactly that tab', () => {
    fc.assert(
      fc.property(
        opens,
        fc.oneof(fc.constant('subagent' as const), fc.nat({ max: 7 })),
        (toOpen, keep) => {
          const layout = createLayout();
          for (const open of toOpen) layout.open(open.kind, open.args, { preview: false });
          const pane = layout.groups[0]!.pane;
          const order = pane.tabOrder;
          const kept =
            keep === 'subagent'
              ? order.find((id) => pane.entries.get(id)?.kind === 'acp-subagent')!
              : order[keep % order.length]!;
          pane.closeOthers(kept);
          expect(pane.tabOrder).toEqual([kept]);
        }
      )
    );
  });
});
