/**
 * Laws, for the task tab layout with the registered file, diff and ACP chat providers' open semantics
 * (kind, mount, resourceKey, onBeforeOpen; resources stubbed), under any sequence of single-click
 * (preview) and double-click (pinned) opens into the active, left or right pane, pane focus
 * changes, and close-active-tab requests whose close confirmation is accepted or vetoed:
 *
 * 1. At most one tab per resource across the layout; re-opening an open resource adds no tab
 *    and makes it the active tab of the focused pane.
 * 2. Each pane holds at most one preview tab per kind (a later preview retargets it), and a
 *    pinned (double-click) open leaves that resource's tab pinned.
 * 3. Closing the active tab (keyboard shortcut path) runs the provider's close confirmation: a
 *    vetoed close leaves the tab open, a confirmed one closes exactly that tab.
 *
 * Guards no shipped fix. Each earlier claim fixed behaviour added by its own PR before merge:
 * ab57205897 and 3a35d56534 (#2695: providers made multi-mount by that PR's tab manager rework;
 * main's providers deduplicated), da389bd6bb (#1922: diff tabs were new in that PR; main showed one
 * diff at a time) and dd318b759c (#1956: the click-only confirmation was new in that PR; main's
 * close-active-tab already ran the guard). None is claimed.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { taskTabContributions } from '@core/manifests/browser/task-tab-contributions';
import type { TabProvider } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';

type Kind = 'file' | 'diff' | 'acp-chat';

/** Verdict the next close confirmation returns. */
let nextCloseVerdict = true;
let confirmations = 0;

function withStubbedResource<K extends string, S, O>(
  provider: TabProvider<K, S, never, O>
): TabProvider<K, S, { dispose(): void }, O> {
  return {
    kind: provider.kind,
    mount: provider.mount,
    resourceKey: provider.resourceKey,
    onBeforeOpen: provider.onBeforeOpen,
    initialize: () => ({ dispose() {} }),
    dispose() {},
    onBeforeClose: () => {
      confirmations += 1;
      return Promise.resolve(nextCloseVerdict);
    },
    TabBarItem: () => null,
    TabBarItemDragPreview: () => null,
    TabContent: () => null,
  };
}

function registeredProvider<K extends Kind>(kind: K): TabProvider<K, unknown, never, unknown> {
  const provider = taskTabContributions.find((candidate) => candidate.kind === kind);
  if (!provider) throw new Error(`No registered task tab provider for '${kind}'`);
  return provider as unknown as TabProvider<K, unknown, never, unknown>;
}

const registry = createTabRegistry([
  withStubbedResource(registeredProvider('file')),
  withStubbedResource(registeredProvider('diff')),
  withStubbedResource(registeredProvider('acp-chat')),
]);

const ctx = {
  viewId: 'task-1',
  projectId: 'project-1',
  workspaceId: 'workspace-1',
  taskId: 'task-1',
  workspacePath: '/repo',
};

const resources = ['a.ts', 'b.ts', 'c.ts'];

function openArgs(kind: Kind, resource: string): Record<string, unknown> {
  switch (kind) {
    case 'file':
      return { path: `/repo/${resource}` };
    case 'diff':
      return { activeFile: { path: resource, group: 'disk' } };
    case 'acp-chat':
      return { conversationId: resource };
  }
}

function keyOf(kind: Kind, resource: string): string {
  switch (kind) {
    case 'file':
      return `/repo/${resource}`;
    case 'diff':
      return `${resource}|disk`;
    case 'acp-chat':
      return resource;
  }
}

type Layout = PaneLayoutStore<typeof registry>;

type Tab = { pane: string; kind: string; key: string; preview: boolean; tabId: string };

function tabsOf(layout: Layout): Tab[] {
  return layout.groups.flatMap((group) =>
    group.pane.tabOrder.map((tabId) => {
      const entry = group.pane.entries.get(tabId)!;
      const def = registry.get(entry.kind as Kind);
      return {
        pane: group.paneId,
        kind: entry.kind,
        key: def.resourceKey(entry.state as never),
        preview: entry.isPreview,
        tabId,
      };
    })
  );
}

function expectInvariants(layout: Layout): void {
  const tabs = tabsOf(layout);
  const identities = tabs.map((tab) => `${tab.kind}:${tab.key}`);
  expect(new Set(identities).size, `one tab per resource: ${identities.join(', ')}`).toBe(
    identities.length
  );
  const previews = tabs.filter((tab) => tab.preview).map((tab) => `${tab.pane}:${tab.kind}`);
  expect(new Set(previews).size, `one preview per pane and kind: ${previews.join(', ')}`).toBe(
    previews.length
  );
}

type Op =
  | { op: 'open'; kind: Kind; resource: number; preview: boolean; target: 'active' | 'right' }
  | { op: 'focus'; pane: number }
  | { op: 'closeActive'; confirm: boolean };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    arbitrary: fc.record({
      op: fc.constant('open' as const),
      kind: fc.constantFrom<Kind>('file', 'diff', 'acp-chat'),
      resource: fc.nat({ max: resources.length - 1 }),
      preview: fc.boolean(),
      target: fc.constantFrom<'active' | 'right'>('active', 'active', 'right'),
    }),
    weight: 4,
  },
  { arbitrary: fc.record({ op: fc.constant('focus' as const), pane: fc.nat() }), weight: 1 },
  {
    arbitrary: fc.record({ op: fc.constant('closeActive' as const), confirm: fc.boolean() }),
    weight: 2,
  }
);

async function settleConfirmation(): Promise<void> {
  for (let i = 0; i < 3; i++) await Promise.resolve();
}

async function apply(layout: Layout, op: Op): Promise<void> {
  if (op.op === 'open') {
    const key = keyOf(op.kind, resources[op.resource]);
    const before = tabsOf(layout);
    const existing = before.find((tab) => tab.kind === op.kind && tab.key === key);
    layout.open(op.kind, openArgs(op.kind, resources[op.resource]) as never, {
      preview: op.preview,
      target: op.target,
    });
    const after = tabsOf(layout);
    const opened = after.find((tab) => tab.kind === op.kind && tab.key === key);
    expect(opened, 'the opened resource has a tab').toBeDefined();
    expect(layout.isActiveInFocusedPane(op.kind, key), 'opened resource is active').toBe(true);
    if (existing) expect(after.length, 're-open adds no tab').toBe(before.length);
    if (!op.preview) expect(opened!.preview, 'double-click pins the tab').toBe(false);
  } else if (op.op === 'focus') {
    layout.setActiveGroup(layout.groups[op.pane % layout.groups.length].paneId);
  } else {
    const pane = layout.focusedPane;
    const activeId = pane.activeTabId;
    if (!activeId || !pane.entries.has(activeId)) return;
    const before = tabsOf(layout).length;
    nextCloseVerdict = op.confirm;
    const confirmationsBefore = confirmations;
    pane.closeActiveTab();
    await settleConfirmation();
    expect(confirmations - confirmationsBefore, 'close confirmation ran').toBe(1);
    expect(pane.entries.has(activeId), op.confirm ? 'confirmed close' : 'vetoed close').toBe(
      !op.confirm
    );
    expect(tabsOf(layout).length).toBe(op.confirm ? before - 1 : before);
  }
  expectInvariants(layout);
}

describe('task tab layout (property)', () => {
  it('keeps one tab per resource, one preview per pane, and honours close vetoes', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { maxLength: 25 }), async (ops) => {
        const layout: Layout = new PaneLayoutStore(registry, ctx);
        try {
          for (const op of ops) await apply(layout, op);
        } finally {
          layout.dispose();
        }
      })
    );
  });
});
