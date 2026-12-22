// Law: for every sequence of open / request close / force close / close others / move / split /
// close pane / focus / snapshot round trip over chat, subagent, terminal-style conversation and
// file tabs, the panes, their tabs, active tabs and the focused pane match a model updated by each
// command, the panes stay a valid layout with one active tab each, no subagent tab outlives a
// user-closed chat, "close others" keeps exactly the chosen tab, a conversation's attention is
// acknowledged (markSeen) by a user close of its tab and never by a programmatic close, preview
// replacement, pane close, snapshot restore or teardown, and snapshots round trip.
//
// Chat tabs hold the real AcpChatTabResource and conversation tabs the real ConversationTabResource
// (only their stores and the task lookups are faked), so the resource files are under test too.
//
// Guards:
// - 52a4e5780a (#3510) the keptTabId part: "close others" from a subagent tab closed that tab via
//   its chat's onClose (PaneStore.closeOthers, AcpChatTabResource.onClose, closeSubagentTabsIn).
//   The other part (sanitizePaneLayoutConversations) is guarded by
//   task-composition-state.property.test.ts; subagent-close-others.property.test.ts (branch -6-e)
//   builds the keptTabId case directly.
// - c14be7615e (#3231) acknowledge attention only on user tab close: PaneStore's userInitiated
//   onClose, and markSeen moved from dispose to onClose in AcpChatTabResource and
//   ConversationTabResource.
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationStore } from '@core/features/conversations/api/browser/conversation-manager';
import { ConversationTabResource } from '@core/features/conversations/browser/conversation-tab-resource';
import type { TabHandle } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import type { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import type { AcpChatStore } from './acp-chat-store';
import { AcpChatTabResource } from './acp-chat-tab-resource';

// Task lookups the real resources make, answered from the world that owns the task.
const env = vi.hoisted(() => ({ worlds: new Map<string, unknown>() }));
vi.mock('@core/features/workbench/api/browser/task-composition-selectors', () => ({
  getTaskComposition: (_projectId: string, taskId: string) => {
    const world = env.worlds.get(taskId) as { layout: unknown } | undefined;
    return world ? { paneLayout: world.layout } : undefined;
  },
}));
vi.mock('@core/features/conversations/api/browser/stores/conversation-registry', () => ({
  conversationRegistry: {
    get: (taskId: string) =>
      (env.worlds.get(taskId) as { conversations: unknown } | undefined)?.conversations,
  },
}));
vi.mock('@core/features/conversations/browser/stores/conversation-session-manager', () => ({
  getConversationSessionManager: () => ({ retryHydration() {} }),
}));
vi.mock('@core/primitives/telemetry/browser/telemetry-scope', () => ({
  setTelemetryConversationScope() {},
}));

// ── A task-like tab world ────────────────────────────────────────────────────

interface Tracked {
  uid: number;
  kind: string;
  tabId: string;
  conversationId?: string;
  /** onClose calls; only counted for the test-owned subagent and file resources. */
  closed: number;
  disposed: number;
}

interface FakeConversation {
  data: { id: string; type: 'acp' | 'pty' };
  /** Attention keeps arriving, so every acknowledgement is observable. */
  readonly seen: boolean;
  markSeen(): void;
}

interface World {
  taskId: string;
  layout: PaneLayoutStore;
  conversations: {
    conversations: Map<string, FakeConversation>;
    renameConversation(): Promise<void>;
  };
  /** Every resource ever initialised, keyed by uid (the pane stores deep-observable copies). */
  tracked: Map<number, Tracked>;
  /** Set while a user close (request close / close others) is executing. */
  userClosing: boolean;
  /** Depth of onActivate calls in progress (activation also acknowledges attention). */
  activating: number;
  /** markSeen calls per conversation during the current user close. */
  acknowledged: Map<string, number>;
  /** Acknowledgements and onClose calls observed outside a user close or activation. */
  stray: string[];
}

let nextTask = 0;

function createWorld(): World {
  const world = {} as World;
  world.taskId = `task-${nextTask++}`;
  world.tracked = new Map();
  world.userClosing = false;
  world.activating = 0;
  world.acknowledged = new Map();
  world.stray = [];
  const conversations = new Map<string, FakeConversation>();
  for (const [id, type] of [
    ['c1', 'acp'],
    ['c2', 'acp'],
    ['p1', 'pty'],
    ['p2', 'pty'],
  ] as const) {
    conversations.set(id, {
      data: { id, type },
      seen: false,
      markSeen() {
        if (world.userClosing) {
          world.acknowledged.set(id, (world.acknowledged.get(id) ?? 0) + 1);
        } else if (world.activating === 0) {
          world.stray.push(`markSeen(${id})`);
        }
      },
    });
  }
  world.conversations = { conversations, renameConversation: async () => {} };
  env.worlds.set(world.taskId, world);

  function track(kind: string, tabId: string, conversationId?: string): number {
    const uid = world.tracked.size;
    world.tracked.set(uid, { uid, kind, tabId, conversationId, closed: 0, disposed: 0 });
    return uid;
  }
  function disposed(uid: number): void {
    const record = world.tracked.get(uid);
    if (record) record.disposed++;
  }
  function activate(run: () => void): void {
    world.activating++;
    try {
      run();
    } finally {
      world.activating--;
    }
  }

  class TrackedAcpChat extends AcpChatTabResource {
    constructor(
      store: AcpChatStore,
      handle: TabHandle,
      readonly uid: number
    ) {
      super(store, handle);
    }
    override dispose(): void {
      disposed(this.uid);
      super.dispose();
    }
    override onActivate(): void {
      activate(() => super.onActivate());
    }
  }

  class TrackedConversation extends ConversationTabResource {
    constructor(
      store: ConversationStore,
      handle: TabHandle,
      readonly uid: number
    ) {
      super(store, world.taskId, handle);
    }
    override dispose(): void {
      disposed(this.uid);
      super.dispose();
    }
    override onActivate(): void {
      activate(() => super.onActivate());
    }
  }

  /** Test-owned resource for kinds whose resource class is not under test here. */
  function plain(kind: string, tabId: string, conversationId?: string) {
    const uid = track(kind, tabId, conversationId);
    return {
      uid,
      store: { conversationId },
      onClose() {
        const record = world.tracked.get(uid);
        if (record) record.closed++;
        if (!world.userClosing) world.stray.push(`onClose(${kind}:${tabId})`);
      },
      dispose: () => disposed(uid),
    };
  }

  const view = {
    TabBarItem: () => null,
    TabBarItemDragPreview: () => null,
    TabContent: () => null,
  };
  const registry = createTabRegistry([
    {
      kind: 'acp-chat',
      mount: 'single',
      resourceKey: (state: { conversationId: string }) => state.conversationId,
      initialize: (
        entry: { tabId: string; state: { conversationId: string } },
        handle: TabHandle
      ) => {
        const { conversationId } = entry.state;
        const store = {
          projectId: 'project',
          taskId: world.taskId,
          conversationId,
          bootstrap() {},
        };
        const uid = track('acp-chat', entry.tabId, conversationId);
        return new TrackedAcpChat(store as unknown as AcpChatStore, handle, uid);
      },
      dispose() {},
      ...view,
    },
    {
      kind: 'conversation',
      mount: 'single',
      resourceKey: (state: { conversationId: string }) => state.conversationId,
      initialize: (
        entry: { tabId: string; state: { conversationId: string } },
        handle: TabHandle
      ) => {
        const { conversationId } = entry.state;
        const store = world.conversations.conversations.get(conversationId);
        const uid = track('conversation', entry.tabId, conversationId);
        return new TrackedConversation(store as unknown as ConversationStore, handle, uid);
      },
      dispose() {},
      ...view,
    },
    {
      kind: 'acp-subagent',
      mount: 'single',
      resourceKey: (state: { conversationId: string; sessionId: string }) =>
        `${state.conversationId}:${state.sessionId}`,
      initialize: (entry: { tabId: string; state: { conversationId: string } }) =>
        plain('acp-subagent', entry.tabId, entry.state.conversationId),
      dispose() {},
      ...view,
    },
    {
      kind: 'file',
      resourceKey: (state: { path: string }) => state.path,
      initialize: (entry: { tabId: string }) => plain('file', entry.tabId),
      dispose() {},
      ...view,
    },
  ]);
  world.layout = new PaneLayoutStore(registry, { viewId: world.taskId });
  world.layout.setViewActive(true);
  return world;
}

/** Tears the world down; the caller then checks `world.stray` (teardown must not acknowledge). */
function disposeWorld(world: World): void {
  try {
    world.layout.dispose();
  } finally {
    env.worlds.delete(world.taskId);
  }
}

function allTabs(
  layout: PaneLayoutStore
): Array<{ paneId: string; pane: PaneStore; tabId: string }> {
  return layout.groups.flatMap(({ paneId, pane }) =>
    pane.tabOrder.map((tabId) => ({ paneId, pane, tabId }))
  );
}

function liveResources(layout: PaneLayoutStore): Set<number> {
  const live = new Set<number>();
  for (const { pane } of layout.groups) {
    for (const resource of pane._resources.values())
      live.add((resource as unknown as { uid: number }).uid);
  }
  return live;
}

function conversationOf(pane: PaneStore, tabId: string): string | undefined {
  return (pane.entries.get(tabId)?.state as { conversationId?: string } | undefined)
    ?.conversationId;
}

/** Runs a user close and checks every closed chat or conversation tab was acknowledged. */
function userClose(world: World, run: () => void): void {
  const before = new Map(
    allTabs(world.layout).map(({ pane, tabId }) => [
      tabId,
      { kind: pane.entries.get(tabId)?.kind, conversationId: conversationOf(pane, tabId) },
    ])
  );
  world.userClosing = true;
  world.acknowledged.clear();
  try {
    run();
  } finally {
    world.userClosing = false;
  }
  const open = new Set(allTabs(world.layout).map(({ tabId }) => tabId));
  for (const [tabId, { kind, conversationId }] of before) {
    if (open.has(tabId) || (kind !== 'acp-chat' && kind !== 'conversation')) continue;
    expect(
      world.acknowledged.get(conversationId ?? '') ?? 0,
      `user-closed ${kind} tab acknowledges ${conversationId}`
    ).toBeGreaterThanOrEqual(1);
  }
}

function assertInvariants(world: World): void {
  const { layout } = world;
  expect(layout.groups.length).toBeGreaterThanOrEqual(1);
  expect(layout.groups.map((g) => g.paneId)).toContain(layout.activePaneId);

  const seen = new Set<string>();
  const singleKeys = new Set<string>();
  for (const { pane } of layout.groups) {
    const order = pane.tabOrder;
    for (const id of order) {
      expect(seen.has(id), `tab ${id} appears in two places`).toBe(false);
      seen.add(id);
    }
    expect([...pane.entries.keys()].sort()).toEqual([...order].sort());
    expect([...pane._resources.keys()].sort()).toEqual([...order].sort());
    if (order.length > 0) {
      const active = pane.resolvedTabs.filter((tab) => tab.isActive).map((tab) => tab.tabId);
      expect(active).toHaveLength(1);
      expect(order).toContain(active[0]);
    }
    for (const id of order) {
      const entry = pane.entries.get(id);
      if (!entry || entry.kind === 'file') continue;
      const key = `${entry.kind}:${pane.registry.get(entry.kind).resourceKey(entry.state as never)}`;
      expect(singleKeys.has(key), `single-mount ${key} open twice`).toBe(false);
      singleKeys.add(key);
    }
  }

  const live = liveResources(layout);
  for (const [uid, record] of world.tracked) {
    if (live.has(uid)) {
      expect(record.disposed, `live ${record.kind} tab disposed`).toBe(0);
      expect(record.closed, `live ${record.kind} tab got onClose`).toBe(0);
    } else {
      expect(record.disposed, `closed ${record.kind} tab disposed once`).toBe(1);
      expect(record.closed).toBeLessThanOrEqual(1);
    }
  }
  expect(world.stray, 'acknowledged outside a user close').toEqual([]);
}

// ── Model ────────────────────────────────────────────────────────────────────
//
// The expected layout: panes in order, each with its tabs in order and its active tab, plus the
// focused pane. Every command applies the expected change here and then compares it with the
// real PaneLayoutStore, so an operation that does nothing (or the wrong thing) is caught even when
// the layout stays structurally valid.

type TabKind = 'acp-chat' | 'acp-subagent' | 'conversation' | 'file';

interface ModelTab {
  readonly kind: TabKind;
  key: string;
  conversationId?: string;
  preview: boolean;
}

interface ModelPane {
  tabs: ModelTab[];
  /** The pane's active tab (the first tab stands in when unset). */
  active: ModelTab | undefined;
  /** Tab count the pane's empty-pane auto-close last saw. */
  seenLength: number;
}

interface Model {
  panes: ModelPane[];
  focused: ModelPane;
}

const MAX_PANES = 8;

function newModel(): Model {
  const pane: ModelPane = { tabs: [], active: undefined, seenLength: 0 };
  return { panes: [pane], focused: pane };
}

function keyOf(kind: TabKind, args: Record<string, unknown>): string {
  if (kind === 'file') return String(args.path);
  if (kind === 'acp-subagent') return `${String(args.conversationId)}:${String(args.sessionId)}`;
  return String(args.conversationId);
}

function label(kind: string, key: string, preview: boolean): string {
  return `${kind}:${key}${preview ? ' (preview)' : ''}`;
}

/** Panes whose tab list changed during one command, in the order they first changed. */
type Touched = ModelPane[];

function touch(touched: Touched, pane: ModelPane): void {
  if (!touched.includes(pane)) touched.push(pane);
}

function removeTab(pane: ModelPane, tab: ModelTab, touched: Touched): void {
  const index = pane.tabs.indexOf(tab);
  if (index === -1) return;
  pane.tabs.splice(index, 1);
  if (pane.active === tab) pane.active = pane.tabs[index] ?? pane.tabs[index - 1];
  touch(touched, pane);
}

/** A user close: closing a chat also closes its subagent tabs everywhere except `kept`. */
function userRemoveTab(
  model: Model,
  pane: ModelPane,
  tab: ModelTab,
  kept: ModelTab | undefined,
  touched: Touched
): void {
  if (!pane.tabs.includes(tab)) return;
  removeTab(pane, tab, touched);
  if (tab.kind !== 'acp-chat') return;
  for (const other of model.panes) {
    for (const sub of [...other.tabs]) {
      if (sub.kind === 'acp-subagent' && sub !== kept && sub.conversationId === tab.conversationId)
        removeTab(other, sub, touched);
    }
  }
}

function moveTab(
  model: Model,
  from: ModelPane,
  tab: ModelTab,
  to: ModelPane,
  touched: Touched
): void {
  if (from === to) return;
  removeTab(from, tab, touched);
  to.tabs.push(tab);
  to.active = tab;
  touch(touched, to);
  model.focused = to;
}

function closePane(model: Model, pane: ModelPane): void {
  if (model.panes.length <= 1) return;
  const index = model.panes.indexOf(pane);
  if (index === -1) return;
  const adjacent = model.panes[index < model.panes.length - 1 ? index + 1 : index - 1];
  model.panes.splice(index, 1);
  if (model.focused === pane) model.focused = adjacent;
}

/** After a command, a pane that was emptied closes while others remain. */
function settle(model: Model, touched: Touched): void {
  for (const pane of touched) {
    if (!model.panes.includes(pane) || pane.tabs.length === pane.seenLength) continue;
    pane.seenLength = pane.tabs.length;
    if (pane.tabs.length === 0) closePane(model, pane);
  }
}

function resolveModelTarget(model: Model, target: TargetChoice): ModelPane {
  if (target === 'active') return model.focused;
  if (typeof target === 'object') return model.panes[target.paneIndex % model.panes.length];
  const index = model.panes.indexOf(model.focused);
  const adjacent = model.panes[target === 'right' ? index + 1 : index - 1];
  if (adjacent) {
    model.focused = adjacent;
    return adjacent;
  }
  if (model.panes.length >= MAX_PANES) return model.focused;
  const pane: ModelPane = { tabs: [], active: undefined, seenLength: 0 };
  model.panes.splice(target === 'right' ? index + 1 : index, 0, pane);
  model.focused = pane;
  return pane;
}

function modelOpen(
  model: Model,
  kind: TabKind,
  args: Record<string, unknown>,
  preview: boolean,
  target: TargetChoice
): void {
  const touched: Touched = [];
  const key = keyOf(kind, args);
  const conversationId = args.conversationId as string | undefined;
  // Single-mount kinds focus (or move to an explicit pane) an already open tab.
  if (kind !== 'file') {
    for (const pane of model.panes) {
      const existing = pane.tabs.find((tab) => tab.kind === kind && tab.key === key);
      if (!existing) continue;
      if (!preview) existing.preview = false;
      const explicit =
        typeof target === 'object' ? model.panes[target.paneIndex % model.panes.length] : undefined;
      if (explicit && explicit !== pane) {
        moveTab(model, pane, existing, explicit, touched);
        settle(model, touched);
      } else {
        model.focused = pane;
        pane.active = existing;
      }
      return;
    }
  }
  const pane = resolveModelTarget(model, target);
  // A preview open replaces the pane's preview tab of the same kind in place.
  const previewTab = preview
    ? pane.tabs.find((tab) => tab.kind === kind && tab.preview)
    : undefined;
  if (previewTab) {
    previewTab.key = key;
    previewTab.conversationId = conversationId;
    pane.active = previewTab;
    return;
  }
  const tab: ModelTab = { kind, key, conversationId, preview };
  pane.tabs.push(tab);
  pane.active = tab;
  touch(touched, pane);
  settle(model, touched);
}

function describeModel(model: Model) {
  return {
    panes: model.panes.map((pane) => {
      const active = pane.active && pane.tabs.includes(pane.active) ? pane.active : pane.tabs[0];
      return {
        tabs: pane.tabs.map((tab) => label(tab.kind, tab.key, tab.preview)),
        active: active ? pane.tabs.indexOf(active) : -1,
      };
    }),
    focused: model.panes.indexOf(model.focused),
  };
}

function describeLayout(layout: PaneLayoutStore) {
  return {
    panes: layout.groups.map(({ pane }) => ({
      tabs: pane.tabOrder.map((tabId) => {
        const entry = pane.entries.get(tabId);
        if (!entry) return `missing:${tabId}`;
        const key = pane.registry.get(entry.kind).resourceKey(entry.state as never);
        return label(entry.kind, key, entry.isPreview);
      }),
      active: pane.tabOrder.indexOf(pane.resolvedActiveTabId ?? ''),
    })),
    focused: layout.groups.findIndex((group) => group.paneId === layout.activePaneId),
  };
}

function expectModel(model: Model, layout: PaneLayoutStore): void {
  expect(describeLayout(layout), 'layout matches the model').toEqual(describeModel(model));
}

/** Invariants on the real world, then the model comparison. */
function check(model: Model, world: World): void {
  assertInvariants(world);
  expectModel(model, world.layout);
}

// ── Commands ─────────────────────────────────────────────────────────────────

type Cmd = fc.Command<Model, World>;

const chatIdArb = fc.constantFrom('c1', 'c2');
const targetArb = fc.oneof(
  { arbitrary: fc.constant('active' as const), weight: 4 },
  { arbitrary: fc.constantFrom('right' as const, 'left' as const), weight: 1 },
  { arbitrary: fc.nat({ max: 3 }).map((paneIndex) => ({ paneIndex })), weight: 1 }
);
type TargetChoice = 'active' | 'right' | 'left' | { paneIndex: number };

function resolveTarget(layout: PaneLayoutStore, target: TargetChoice) {
  if (typeof target === 'string') return target;
  return { paneId: layout.groups[target.paneIndex % layout.groups.length].paneId };
}

class OpenCommand implements Cmd {
  constructor(
    readonly kind: TabKind,
    readonly args: Record<string, unknown>,
    readonly preview: boolean,
    readonly target: TargetChoice
  ) {}
  check = () => true;
  run(model: Model, world: World): void {
    const target = resolveTarget(world.layout, this.target);
    world.layout.open(this.kind, this.args, { preview: this.preview, target });
    modelOpen(model, this.kind, this.args, this.preview, this.target);
    check(model, world);
  }
  toString = () =>
    `open(${this.kind}, ${JSON.stringify(this.args)}, preview=${this.preview}, ${JSON.stringify(this.target)})`;
}

/** A tab located in both the model and the real layout (they match before every command). */
interface Picked {
  modelPane: ModelPane;
  modelTab: ModelTab;
  paneId: string;
  pane: PaneStore;
  tabId: string;
}

function locate(model: Model, world: World, modelPane: ModelPane, modelTab: ModelTab): Picked {
  const group = world.layout.groups[model.panes.indexOf(modelPane)];
  return {
    modelPane,
    modelTab,
    paneId: group.paneId,
    pane: group.pane,
    tabId: group.pane.tabOrder[modelPane.tabs.indexOf(modelTab)],
  };
}

function modelTabs(model: Model): Array<{ pane: ModelPane; tab: ModelTab }> {
  return model.panes.flatMap((pane) => pane.tabs.map((tab) => ({ pane, tab })));
}

abstract class PickTabCommand implements Cmd {
  constructor(readonly pick: number) {}
  check = () => true;
  protected picked(model: Model, world: World): Picked | undefined {
    const tabs = modelTabs(model);
    if (tabs.length === 0) return undefined;
    const { pane, tab } = tabs[this.pick % tabs.length];
    return locate(model, world, pane, tab);
  }
  abstract run(model: Model, world: World): void;
}

class RequestCloseCommand extends PickTabCommand {
  run(model: Model, world: World): void {
    const tab = this.picked(model, world);
    if (!tab) return;
    const resource = tab.pane._resources.get(tab.tabId) as unknown as { uid: number };
    const entry = tab.pane.entries.get(tab.tabId);
    userClose(world, () => tab.pane.requestCloseTab(tab.tabId));
    const touched: Touched = [];
    userRemoveTab(model, tab.modelPane, tab.modelTab, undefined, touched);
    settle(model, touched);
    const record = world.tracked.get(resource.uid);
    if (entry?.kind === 'acp-subagent' || entry?.kind === 'file') {
      expect(record?.closed, 'a user-closed tab gets onClose once').toBe(1);
    }
    if (entry?.kind === 'acp-chat') {
      const dangling = allTabs(world.layout).filter(
        ({ pane, tabId }) =>
          pane.entries.get(tabId)?.kind === 'acp-subagent' &&
          conversationOf(pane, tabId) === record?.conversationId
      );
      expect(dangling, 'subagent tabs outlive their closed conversation').toEqual([]);
    }
    check(model, world);
  }
  toString = () => `requestClose(#${this.pick})`;
}

class ForceCloseCommand extends PickTabCommand {
  run(model: Model, world: World): void {
    const tab = this.picked(model, world);
    if (!tab) return;
    tab.pane.closeTab(tab.tabId);
    const touched: Touched = [];
    removeTab(tab.modelPane, tab.modelTab, touched);
    settle(model, touched);
    check(model, world);
  }
  toString = () => `forceClose(#${this.pick})`;
}

function closeOthers(model: Model, world: World, tab: Picked): void {
  userClose(world, () => tab.pane.closeOthers(tab.tabId));
  const touched: Touched = [];
  for (const other of tab.modelPane.tabs.filter((t) => t !== tab.modelTab)) {
    userRemoveTab(model, tab.modelPane, other, tab.modelTab, touched);
  }
  settle(model, touched);
  expect(tab.pane.tabOrder, 'close others keeps exactly the chosen tab').toEqual([tab.tabId]);
  check(model, world);
}

class CloseOthersCommand extends PickTabCommand {
  run(model: Model, world: World): void {
    const tab = this.picked(model, world);
    if (tab) closeOthers(model, world, tab);
  }
  toString = () => `closeOthers(#${this.pick})`;
}

/** Close others from a subagent tab, preferring one whose chat shares its pane. */
class CloseOthersFromSubagentCommand extends PickTabCommand {
  run(model: Model, world: World): void {
    const subagents = modelTabs(model).filter(({ tab }) => tab.kind === 'acp-subagent');
    const withChat = subagents.filter(({ pane, tab }) =>
      pane.tabs.some(
        (other) => other.kind === 'acp-chat' && other.conversationId === tab.conversationId
      )
    );
    const candidates = withChat.length > 0 ? withChat : subagents;
    if (candidates.length === 0) return;
    const { pane, tab } = candidates[this.pick % candidates.length];
    closeOthers(model, world, locate(model, world, pane, tab));
  }
  toString = () => `closeOthersFromSubagent(#${this.pick})`;
}

class MoveCommand extends PickTabCommand {
  constructor(
    pick: number,
    readonly toPane: number
  ) {
    super(pick);
  }
  run(model: Model, world: World): void {
    const tab = this.picked(model, world);
    if (!tab) return;
    const resource = tab.pane._resources.get(tab.tabId);
    const to = world.layout.groups[this.toPane % world.layout.groups.length];
    world.layout.moveTab(tab.tabId, tab.paneId, to.paneId);
    const touched: Touched = [];
    moveTab(
      model,
      tab.modelPane,
      tab.modelTab,
      model.panes[this.toPane % model.panes.length],
      touched
    );
    settle(model, touched);
    const owner = world.layout.groups.find((g) => g.pane.entries.has(tab.tabId));
    expect(owner?.pane._resources.get(tab.tabId), 'a moved tab keeps its resource').toBe(resource);
    check(model, world);
  }
  toString = () => `move(#${this.pick} -> pane ${this.toPane})`;
}

class SplitRightCommand implements Cmd {
  check = () => true;
  run(model: Model, world: World): void {
    world.layout.splitRight();
    const source = model.focused;
    if (model.panes.length < MAX_PANES && source.tabs.length >= 2) {
      const active =
        source.active && source.tabs.includes(source.active) ? source.active : source.tabs[0];
      const pane: ModelPane = { tabs: [], active: undefined, seenLength: 0 };
      model.panes.splice(model.panes.indexOf(source) + 1, 0, pane);
      const touched: Touched = [];
      moveTab(model, source, active, pane, touched);
      settle(model, touched);
    }
    check(model, world);
  }
  toString = () => 'splitRight()';
}

class ClosePaneCommand implements Cmd {
  constructor(readonly index: number) {}
  check = () => true;
  run(model: Model, world: World): void {
    world.layout.closePane(world.layout.groups[this.index % world.layout.groups.length].paneId);
    closePane(model, model.panes[this.index % model.panes.length]);
    check(model, world);
  }
  toString = () => `closePane(${this.index})`;
}

class FocusCommand implements Cmd {
  constructor(
    readonly paneIndex: number,
    readonly tabIndex: number,
    readonly reorderTo: number
  ) {}
  check = () => true;
  run(model: Model, world: World): void {
    const group = world.layout.groups[this.paneIndex % world.layout.groups.length];
    world.layout.setActiveGroup(group.paneId);
    const order = group.pane.tabOrder;
    if (order.length > 0) {
      group.pane.setActiveTab(order[this.tabIndex % order.length]);
      group.pane.reorderTabs(this.tabIndex % order.length, this.reorderTo % order.length);
    }
    const pane = model.panes[this.paneIndex % model.panes.length];
    model.focused = pane;
    if (pane.tabs.length > 0) {
      const from = this.tabIndex % pane.tabs.length;
      const to = this.reorderTo % pane.tabs.length;
      pane.active = pane.tabs[from];
      const [moved] = pane.tabs.splice(from, 1);
      pane.tabs.splice(to, 0, moved);
    }
    check(model, world);
  }
  toString = () =>
    `focus(pane ${this.paneIndex}, tab ${this.tabIndex}, reorder->${this.reorderTo})`;
}

class RoundTripCommand implements Cmd {
  check = () => true;
  run(model: Model, world: World): void {
    const snapshot = JSON.parse(JSON.stringify(world.layout.snapshot));
    const restored = createWorld();
    try {
      restored.layout.restoreSnapshot(snapshot);
      expect(JSON.parse(JSON.stringify(restored.layout.snapshot))).toEqual(snapshot);
      assertInvariants(restored);
      expectModel(model, restored.layout);
    } finally {
      disposeWorld(restored);
    }
    expect(restored.stray, 'acknowledged on restore or teardown').toEqual([]);
  }
  toString = () => 'snapshotRoundTrip()';
}

const openChatArb = fc
  .tuple(chatIdArb, fc.boolean(), targetArb)
  .map(
    ([conversationId, preview, target]) =>
      new OpenCommand('acp-chat', { conversationId }, preview, target)
  );
const openSubagentArb = fc
  .tuple(chatIdArb, fc.constantFrom('s1', 's2'), fc.boolean(), targetArb)
  .map(
    ([conversationId, sessionId, preview, target]) =>
      new OpenCommand('acp-subagent', { conversationId, sessionId }, preview, target)
  );
const pickArb = fc.nat({ max: 7 });

// Chat and subagent opens are listed twice so conversations with subagents are common, and
// close-others-from-a-subagent twice so the keptTabId case is reached on every seed.
const commandsArb = fc.commands(
  [
    openChatArb,
    openChatArb,
    openSubagentArb,
    openSubagentArb,
    fc
      .tuple(fc.constantFrom('p1', 'p2'), fc.boolean(), targetArb)
      .map(
        ([conversationId, preview, target]) =>
          new OpenCommand('conversation', { conversationId }, preview, target)
      ),
    fc
      .tuple(fc.constantFrom('a.ts', 'b.ts', 'c.ts'), fc.boolean(), targetArb)
      .map(([path, preview, target]) => new OpenCommand('file', { path }, preview, target)),
    pickArb.map((pick) => new RequestCloseCommand(pick)),
    pickArb.map((pick) => new ForceCloseCommand(pick)),
    pickArb.map((pick) => new CloseOthersCommand(pick)),
    pickArb.map((pick) => new CloseOthersFromSubagentCommand(pick)),
    pickArb.map((pick) => new CloseOthersFromSubagentCommand(pick)),
    fc.tuple(pickArb, fc.nat({ max: 3 })).map(([pick, to]) => new MoveCommand(pick, to)),
    fc.constant(new SplitRightCommand()),
    fc.nat({ max: 3 }).map((index) => new ClosePaneCommand(index)),
    fc
      .tuple(fc.nat({ max: 3 }), pickArb, pickArb)
      .map(([pane, tab, to]) => new FocusCommand(pane, tab, to)),
    fc.constant(new RoundTripCommand()),
  ],
  { maxCommands: 25 }
);

describe('pane layout model', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
  it(
    'for every sequence of tab and pane operations, the panes, their tabs, active tabs and the focused pane match the model, no subagent tab outlives a user-closed chat, close others keeps the chosen tab, only user closes acknowledge attention, and snapshots round trip',
    () => {
      fc.assert(
        fc.property(commandsArb, (commands) => {
          const world = createWorld();
          try {
            const model = newModel();
            expectModel(model, world.layout);
            fc.modelRun(() => ({ model, real: world }), commands);
          } finally {
            disposeWorld(world);
          }
          expect(world.stray, 'acknowledged on teardown').toEqual([]);
        }),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    },
    timeout
  );
});
