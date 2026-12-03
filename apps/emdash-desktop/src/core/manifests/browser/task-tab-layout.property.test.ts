/**
 * Laws, for the task tab layout with the registered file, diff and ACP chat providers' open semantics
 * (kind, mount, resourceKey, onBeforeOpen; resources stubbed), under any sequence of single-click
 * (preview) and double-click (pinned) opens into the active, left or right pane, pane focus
 * changes, and close-active-tab requests whose close confirmation is accepted or vetoed, the
 * layout matches a model (panes in order, each pane's tabs with their preview flag and active
 * tab, and the focused pane) after every command:
 *
 * 1. At most one tab per resource across the layout; re-opening an open resource adds no tab
 *    and makes it the active tab of the focused pane.
 * 2. A preview (single-click) open of a new resource produces a preview tab, replacing in place
 *    the target pane's earlier preview of that kind; a pinned (double-click) open produces a
 *    pinned tab, or pins the resource's existing one.
 * 3. A `left` or `right` open of a new resource lands in the pane on that side of the focused
 *    one, creating it there when none exists, and focuses it.
 * 4. Closing the active tab (keyboard shortcut path) runs the provider's close confirmation: a
 *    vetoed close leaves the tab open, a confirmed one closes exactly that tab, and an emptied
 *    pane other than the last one closes.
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

/** Mirrors `PaneLayoutStore`'s pane cap; a `left`/`right` open past it stays in the focused pane. */
const MAX_PANES = 8;

type Target = 'active' | 'left' | 'right';
type ModelTab = { kind: Kind; key: string; preview: boolean };
type ModelPane = { tabs: ModelTab[]; active: number | undefined };
type Model = { panes: ModelPane[]; focused: number };
type Real = { layout: Layout };

/** The real layout read into the model's shape: panes in order, tabs in order, active indexes. */
function observe(layout: Layout): Model {
  const panes = layout.groups.map(({ pane }) => ({
    tabs: pane.tabOrder.map((tabId) => {
      const entry = pane.entries.get(tabId)!;
      const def = registry.get(entry.kind as Kind);
      return {
        kind: entry.kind as Kind,
        key: def.resourceKey(entry.state as never),
        preview: entry.isPreview,
      };
    }),
    active:
      pane.activeTabId !== undefined && pane.entries.has(pane.activeTabId)
        ? pane.tabOrder.indexOf(pane.activeTabId)
        : undefined,
  }));
  const focused = layout.groups.findIndex((group) => group.paneId === layout.activePaneId);
  return { panes, focused };
}

function expectAgrees(model: Model, layout: Layout): void {
  expect(observe(layout)).toEqual(model);
}

function describeModel(model: Model): string {
  return model.panes
    .map((pane, index) => {
      const tabs = pane.tabs.map(
        (tab, i) => `${i === pane.active ? '*' : ''}${tab.kind}:${tab.key}${tab.preview ? '?' : ''}`
      );
      return `${index === model.focused ? '>' : ''}[${tabs.join(' ')}]`;
    })
    .join(' ');
}

class OpenCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly kind: Kind,
    readonly resource: number,
    readonly preview: boolean,
    readonly target: Target
  ) {}

  check(): boolean {
    return true;
  }

  async run(model: Model, { layout }: Real): Promise<void> {
    const key = keyOf(this.kind, resources[this.resource]);
    const before = describeModel(model);
    layout.open(this.kind, openArgs(this.kind, resources[this.resource]) as never, {
      preview: this.preview,
      target: this.target,
    });
    this.apply(model, key);
    expect(observe(layout), `after ${this.toString()} from ${before}`).toEqual(model);
    expect(layout.isActiveInFocusedPane(this.kind, key), 'opened resource is active').toBe(true);
  }

  /**
   * A resource already open anywhere is focused where it is (a double-click pins it). Otherwise
   * `left`/`right` move to the adjacent pane, creating it below the cap; a preview open then
   * retargets the pane's preview tab of that kind in place, and any other open appends a tab.
   */
  private apply(model: Model, key: string): void {
    for (const [index, pane] of model.panes.entries()) {
      const at = pane.tabs.findIndex((tab) => tab.kind === this.kind && tab.key === key);
      if (at === -1) continue;
      model.focused = index;
      pane.active = at;
      if (!this.preview) pane.tabs[at].preview = false;
      return;
    }

    if (this.target !== 'active') {
      const adjacent = this.target === 'right' ? model.focused + 1 : model.focused - 1;
      if (adjacent >= 0 && adjacent < model.panes.length) {
        model.focused = adjacent;
      } else if (model.panes.length < MAX_PANES) {
        const insertAt = this.target === 'right' ? model.focused + 1 : model.focused;
        model.panes.splice(insertAt, 0, { tabs: [], active: undefined });
        model.focused = insertAt;
      }
    }

    const pane = model.panes[model.focused];
    const opened: ModelTab = { kind: this.kind, key, preview: this.preview };
    if (this.preview) {
      const previewAt = pane.tabs.findIndex((tab) => tab.kind === this.kind && tab.preview);
      if (previewAt !== -1) {
        pane.tabs[previewAt] = opened;
        pane.active = previewAt;
        return;
      }
    }
    pane.tabs.push(opened);
    pane.active = pane.tabs.length - 1;
  }

  toString(): string {
    const click = this.preview ? 'preview' : 'pinned';
    return `open(${this.kind}:${resources[this.resource]}, ${click}, ${this.target})`;
  }
}

class FocusCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly pane: number) {}

  check(): boolean {
    return true;
  }

  async run(model: Model, { layout }: Real): Promise<void> {
    const index = this.pane % layout.groups.length;
    layout.setActiveGroup(layout.groups[index].paneId);
    model.focused = index;
    expectAgrees(model, layout);
  }

  toString(): string {
    return `focus(${this.pane})`;
  }
}

async function settleConfirmation(): Promise<void> {
  for (let i = 0; i < 3; i++) await Promise.resolve();
}

class CloseActiveCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly confirm: boolean) {}

  check(): boolean {
    return true;
  }

  async run(model: Model, { layout }: Real): Promise<void> {
    nextCloseVerdict = this.confirm;
    const confirmationsBefore = confirmations;
    layout.focusedPane.closeActiveTab();
    await settleConfirmation();

    const pane = model.panes[model.focused];
    const active = pane.active;
    expect(confirmations - confirmationsBefore, 'close confirmation runs once per close').toBe(
      active === undefined ? 0 : 1
    );
    if (active !== undefined && this.confirm) {
      pane.tabs.splice(active, 1);
      pane.active = active < pane.tabs.length ? active : active > 0 ? active - 1 : undefined;
      if (pane.tabs.length === 0 && model.panes.length > 1) {
        const index = model.focused;
        model.panes.splice(index, 1);
        model.focused = index < model.panes.length ? index : index - 1;
      }
    }
    expectAgrees(model, layout);
  }

  toString(): string {
    return `closeActive(${this.confirm ? 'confirm' : 'veto'})`;
  }
}

const openArb = fc
  .record({
    kind: fc.constantFrom<Kind>('file', 'diff', 'acp-chat'),
    resource: fc.nat({ max: resources.length - 1 }),
    preview: fc.boolean(),
    target: fc.constantFrom<Target>('active', 'active', 'left', 'right'),
  })
  .map(({ kind, resource, preview, target }) => new OpenCommand(kind, resource, preview, target));

const closeArb = fc.boolean().map((confirm) => new CloseActiveCommand(confirm));

/** Opens are listed twice and closes twice so they outweigh focus changes. */
const commandsArb = fc.commands(
  [
    openArb,
    openArb,
    closeArb,
    closeArb,
    fc.nat({ max: MAX_PANES }).map((pane) => new FocusCommand(pane)),
  ],
  { maxCommands: 30 }
);

describe('task tab layout (property)', () => {
  it('matches a model of panes, tabs, preview flags and focus after every command', async () => {
    await fc.assert(
      fc.asyncProperty(commandsArb, async (commands) => {
        const layout: Layout = new PaneLayoutStore(registry, ctx);
        try {
          await fc.asyncModelRun(
            () => ({
              model: { panes: [{ tabs: [], active: undefined }], focused: 0 },
              real: { layout },
            }),
            commands
          );
        } finally {
          layout.dispose();
        }
      })
    );
  });
});
