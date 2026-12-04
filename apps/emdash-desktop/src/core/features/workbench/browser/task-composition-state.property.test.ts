// Laws: sanitising a pane layout against the live conversations drops exactly the chat, conversation
// and subagent tabs of missing conversations and keeps a valid active tab per group; resolving
// persisted paths makes file tabs absolute and leaves diff tabs checkout-relative; sanitising a
// diff selection only drops stale working-tree selections. The first two are idempotent and
// their output passes the persisted memento schema.
//
// Guards:
// - 52a4e5780a (#3510) the sanitizePaneLayoutConversations part: subagent tabs survived the deletion
//   of their conversation (the keptTabId part is guarded by subagent-pane-layout.property.test.ts).
// - d951259835 (#3015) the resolvePaneLayoutFilePaths part: restored diff tabs had their paths made
//   absolute. (The fix's other part, sanitizeDiffSelection no longer resolving the selected path,
//   cannot be reverted in today's signature, which has no workspace path; it is not claimed.)
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  taskPaneLayoutSnapshotSchema,
  type TabDescriptor,
  type TaskPaneLayoutState,
} from '@core/features/tasks/contributions/mementos';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import {
  resolvePaneLayoutFilePaths,
  sanitizePaneLayoutConversations,
} from './task-composition-state';

const CONVERSATION_KINDS = new Set(['conversation', 'acp-chat', 'acp-subagent']);

const conversationIdArb = fc.constantFrom('c1', 'c2', 'c3', 'c4');
const segmentArb = fc.constantFrom('src', 'lib', 'a.ts', 'index.ts', 'deep dir', 'x');
const relPathArb = fc
  .array(segmentArb, { minLength: 1, maxLength: 3 })
  .map((segments) => portablePath(segments.join('/')));
const diffGroupArb = fc.constantFrom('disk', 'staged', 'git', 'pr') as fc.Arbitrary<
  'disk' | 'staged' | 'git' | 'pr'
>;

function tabArb(tabId: string): fc.Arbitrary<TabDescriptor> {
  return fc.oneof(
    fc.record({
      kind: fc.constantFrom('conversation', 'acp-chat') as fc.Arbitrary<
        'conversation' | 'acp-chat'
      >,
      tabId: fc.constant(tabId),
      conversationId: conversationIdArb,
      isPreview: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant('acp-subagent' as const),
      tabId: fc.constant(tabId),
      conversationId: conversationIdArb,
      sessionId: fc.constantFrom('s1', 's2'),
      isPreview: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant('terminal' as const),
      tabId: fc.constant(tabId),
      terminalId: fc.constantFrom('t1', 't2'),
      isPreview: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant('file' as const),
      tabId: fc.constant(tabId),
      path: relPathArb,
      isPreview: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant('diff' as const),
      tabId: fc.constant(tabId),
      path: relPathArb,
      diffGroup: diffGroupArb,
      originalRef: fc.constant({ kind: 'commit' as const, sha: 'HEAD' }),
      isPreview: fc.boolean(),
    })
  );
}

/** Pane layouts with globally unique tab ids and 1..3 groups. */
const layoutArb: fc.Arbitrary<TaskPaneLayoutState> = fc
  .array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 3 })
  .chain((sizes) => {
    let next = 0;
    const groups = sizes.map((size, groupIndex) => {
      const tabIds = Array.from({ length: size }, () => `tab-${next++}`);
      return fc.record({
        groupId: fc.constant(`g${groupIndex}`),
        tabManager: fc.record({
          tabs: fc.tuple(...tabIds.map(tabArb)),
          activeTabId: fc.option(fc.constantFrom(...tabIds, 'tab-missing'), { nil: undefined }),
        }),
      });
    });
    return fc.record({
      version: fc.constant('2' as const),
      groups: fc.tuple(...groups),
      activeGroupId: fc.constantFrom(...sizes.map((_, i) => `g${i}`), 'g-missing'),
    });
  }) as fc.Arbitrary<TaskPaneLayoutState>;

const conversationSetArb = fc.subarray(['c1', 'c2', 'c3', 'c4']).map((ids) => new Set<string>(ids));

const workspacePathArb = fc.constantFrom('/tmp/ws', '/home/u/proj', '/tmp/ws/nested dir');

function conversationOf(tab: TabDescriptor): string | undefined {
  return CONVERSATION_KINDS.has(tab.kind) && 'conversationId' in tab
    ? tab.conversationId
    : undefined;
}

describe('task composition state laws', () => {
  it('for every pane layout and set of live conversations, sanitising leaves no tab bound to a missing conversation, keeps every other tab, and leaves each group with an active tab it contains', () => {
    fc.assert(
      fc.property(layoutArb, conversationSetArb, (layout, live) => {
        const result = sanitizePaneLayoutConversations(layout, live);
        expect(result.groups.map((g) => g.groupId)).toEqual(layout.groups.map((g) => g.groupId));
        result.groups.forEach((group, index) => {
          const tabs = group.tabManager.tabs;
          for (const tab of tabs) {
            const conversationId = conversationOf(tab);
            if (conversationId !== undefined) expect(live.has(conversationId)).toBe(true);
          }
          const expected = layout.groups[index].tabManager.tabs.filter((tab) => {
            const conversationId = conversationOf(tab);
            return conversationId === undefined || live.has(conversationId);
          });
          expect(tabs.map((tab) => tab.tabId)).toEqual(expected.map((tab) => tab.tabId));
          if (tabs.length === 0) expect(group.tabManager.activeTabId).toBeUndefined();
          else expect(tabs.map((tab) => tab.tabId)).toContain(group.tabManager.activeTabId);
        });
        expect(result.groups.map((g) => g.groupId)).toContain(result.activeGroupId);
        // Idempotent, and survives a persist/restore round trip through the memento schema.
        expect(sanitizePaneLayoutConversations(result, live)).toEqual(result);
        const restored = {
          ...result,
          ...taskPaneLayoutSnapshotSchema.parse(JSON.parse(JSON.stringify(result))),
        };
        expect(sanitizePaneLayoutConversations(restored, live)).toEqual(restored);
      })
    );
  });

  it('for every pane layout and workspace path, resolving file paths leaves diff tab paths checkout-relative and resolves file tabs idempotently', () => {
    fc.assert(
      fc.property(layoutArb, workspacePathArb, (layout, workspacePath) => {
        const result = resolvePaneLayoutFilePaths(layout, workspacePath);
        result.groups.forEach((group, groupIndex) => {
          group.tabManager.tabs.forEach((tab, tabIndex) => {
            const before = layout.groups[groupIndex].tabManager.tabs[tabIndex];
            if (tab.kind === 'diff') {
              expect(tab).toEqual(before);
              expect(tab.path.startsWith('/')).toBe(false);
            } else if (tab.kind === 'file') {
              expect(tab.path.startsWith(`${workspacePath}/`)).toBe(true);
            } else {
              expect(tab).toEqual(before);
            }
          });
        });
        expect(resolvePaneLayoutFilePaths(result, workspacePath)).toEqual(result);
        // Diff tabs must still satisfy the persisted (checkout-relative) schema.
        expect(
          taskPaneLayoutSnapshotSchema.safeParse(JSON.parse(JSON.stringify(result))).success
        ).toBe(true);
      })
    );
  });
});
