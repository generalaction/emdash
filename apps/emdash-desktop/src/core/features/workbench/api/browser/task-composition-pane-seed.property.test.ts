/**
 * Law: across any sequence of opening a task, opening and closing conversation tabs, and
 * reopening the task, the reopened focused pane shows exactly the persisted tabs; a task with no
 * persisted layout opens exactly one tab, for its initial conversation, once the conversation
 * list has loaded (none when it has no initial conversation).
 *
 * Every persisted layout here keeps at least one tab; restoring an empty layout is not covered.
 *
 * Guards afe667a6ea (#1986): a new task opened with no conversation tab because the initial
 * conversation was not yet in the store when the default tab was chosen (today: the tab is chosen
 * after the conversation list has loaded).
 */
import fc from 'fast-check';
import { comparer, reaction, type IReactionDisposer } from 'mobx';
import { describe, expect, it } from 'vitest';
import { TaskComposition } from '@core/features/workbench/api/browser/task-composition';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import type {
  PaneLayoutSnapshotDocument,
  PaneLayoutSnapshotMemento,
} from '@core/primitives/workbench-shell/browser/tabs/persistence';

/**
 * Fixture for properties of `TaskComposition.hydrateAndSeedPaneLayout`: a task that is opened,
 * edited and reopened across sessions, with a persisted pane-layout memento shared by every
 * session and a real PaneLayoutStore per session.
 */
type ConversationState = { conversationId: string };

function conversationProvider<K extends string>(kind: K) {
  return {
    kind,
    mount: 'single' as const,
    resourceKey: (state: ConversationState) => state.conversationId,
    initialize: () => ({ dispose() {} }),
    dispose() {},
    TabBarItem: () => null,
    TabBarItemDragPreview: () => null,
    TabContent: () => null,
  };
}

const registry = createTabRegistry([
  conversationProvider('conversation'),
  conversationProvider('acp-chat'),
]);
type SeedLayout = PaneLayoutStore<typeof registry>;

/** The persisted pane-layout memento, outliving every session of the task. */
class PersistedLayout implements PaneLayoutSnapshotMemento {
  readonly ready = Promise.resolve();
  hasStoredValue = false;
  value: PaneLayoutSnapshotDocument = {
    version: '2',
    groups: [{ groupId: 'default', tabManager: { tabs: [], activeTabId: undefined } }],
    activeGroupId: 'default',
  };

  read(): PaneLayoutSnapshotDocument {
    return this.value;
  }

  autoPersist(read: () => PaneLayoutSnapshotDocument): IReactionDisposer {
    return reaction(
      read,
      (value) => {
        this.value = value;
        this.hasStoredValue = true;
      },
      { equals: comparer.structural }
    );
  }
}

type SeedConversation = { id: string; initial: boolean; type: 'acp' | 'pty' };

/** Conversation manager stand-in whose list arrives only when `list.load()` is awaited. */
class Conversations {
  readonly conversations = new Map<
    string,
    { isInitialConversation: boolean; data: { type: 'acp' | 'pty' } }
  >();
  readonly list: { load: () => Promise<void> };

  constructor(all: SeedConversation[], preloaded: boolean) {
    const fill = () => {
      for (const c of all) {
        this.conversations.set(c.id, { isInitialConversation: c.initial, data: { type: c.type } });
      }
    };
    if (preloaded) fill();
    this.list = {
      load: async () => {
        // Slower than hydrating the pane layout, so choosing the default tab before this resolves
        // (an unawaited load) sees no conversations.
        for (let tick = 0; tick < 50; tick += 1) await Promise.resolve();
        fill();
      },
    };
  }
}

type Session = { layout: SeedLayout; composition: TaskComposition };

type SeedWorld = {
  conversations: SeedConversation[];
  preloaded: boolean;
  persisted: PersistedLayout;
  session: Session | null;
};

type SeedModel = {
  conversations: SeedConversation[];
  /** Conversation ids open in the current session, or null before the first open. */
  open: string[] | null;
  /** Conversation ids in the persisted layout, or null when nothing was ever persisted. */
  stored: string[] | null;
};

const ctx = { viewId: 'task-1', projectId: 'project-1', workspaceId: 'ws-1', taskId: 'task-1' };

function openIds(session: Session): string[] {
  return session.layout.groups
    .flatMap((group) => group.pane.tabOrder.map((id) => group.pane.entries.get(id)))
    .map((entry) => (entry?.state as ConversationState | undefined)?.conversationId ?? '?')
    .sort();
}

async function openSession(world: SeedWorld): Promise<void> {
  world.session?.layout.dispose();
  const layout = new PaneLayoutStore(registry, ctx, world.persisted);
  const composition = Object.create(TaskComposition.prototype) as TaskComposition;
  Object.defineProperties(composition, {
    _paneHydrated: { value: false, writable: true },
    _conversations: { value: new Conversations(world.conversations, world.preloaded) },
    space: { value: { ready: Promise.resolve() } },
    paneLayout: { value: layout },
  });
  await (
    composition as unknown as { hydrateAndSeedPaneLayout(): Promise<void> }
  ).hydrateAndSeedPaneLayout();
  // initializeReadyWorkspace starts persistence after the seed.
  layout.startPersistence();
  world.session = { layout, composition };
}

/** Reopens the task (app restart or a fresh task view): a new composition hydrates and seeds. */
class ReopenCommand implements fc.AsyncCommand<SeedModel, SeedWorld> {
  check(): boolean {
    return true;
  }
  async run(model: SeedModel, world: SeedWorld): Promise<void> {
    await openSession(world);
    const initial = model.conversations.find((c) => c.initial);
    model.open = model.stored ? [...model.stored] : initial ? [initial.id] : [];
    expect(openIds(world.session!)).toEqual([...model.open].sort());
  }
  toString(): string {
    return 'reopen';
  }
}

class OpenConversationCommand implements fc.AsyncCommand<SeedModel, SeedWorld> {
  constructor(readonly index: number) {}
  check(model: SeedModel): boolean {
    const target = model.conversations[this.index % model.conversations.length];
    return model.open !== null && !model.open.includes(target.id);
  }
  async run(model: SeedModel, world: SeedWorld): Promise<void> {
    const target = model.conversations[this.index % model.conversations.length];
    const kind = target.type === 'acp' ? 'acp-chat' : 'conversation';
    world.session!.layout.open(kind, { conversationId: target.id }, { preview: false });
    model.open = [...model.open!, target.id];
    model.stored = [...model.open];
    expect(openIds(world.session!)).toEqual([...model.open].sort());
  }
  toString(): string {
    return `open(${this.index})`;
  }
}

class CloseTabCommand implements fc.AsyncCommand<SeedModel, SeedWorld> {
  constructor(
    readonly index: number,
    readonly minimumTabs: number
  ) {}
  check(model: SeedModel): boolean {
    return model.open !== null && model.open.length >= this.minimumTabs;
  }
  async run(model: SeedModel, world: SeedWorld): Promise<void> {
    const pane = world.session!.layout.focusedPane;
    const tabId = pane.tabOrder[this.index % pane.tabOrder.length];
    const entry = pane.entries.get(tabId);
    if (!entry) throw new Error(`No entry for tab ${tabId}`);
    const closed = (entry.state as ConversationState).conversationId;
    pane.closeTab(tabId);
    model.open = model.open!.filter((id) => id !== closed);
    model.stored = [...model.open];
    expect(openIds(world.session!)).toEqual([...model.open].sort());
  }
  toString(): string {
    return `closeTab(${this.index})`;
  }
}

const conversationsArb: fc.Arbitrary<SeedConversation[]> = fc
  .record({
    types: fc.array(fc.constantFrom<'acp' | 'pty'>('acp', 'pty'), { minLength: 1, maxLength: 4 }),
    initialIndex: fc.option(fc.nat(), { nil: undefined }),
  })
  .map(({ types, initialIndex }) =>
    types.map((type, i) => ({
      id: `conversation-${i + 1}`,
      type,
      initial: initialIndex !== undefined && initialIndex % types.length === i,
    }))
  );

/**
 * Sessions of one task: the first command always opens it; later commands open and close
 * conversation tabs and reopen the task. `minimumTabsToClose` 2 keeps every persisted layout
 * non-empty; 1 lets the user close the last tab.
 */
function paneSeedScenarioArb(minimumTabsToClose: 1 | 2) {
  return fc.record({
    conversations: conversationsArb,
    preloaded: fc.boolean(),
    commands: fc.commands(
      [
        fc.constant(new ReopenCommand()),
        fc.nat().map((i) => new OpenConversationCommand(i)),
        fc.nat().map((i) => new CloseTabCommand(i, minimumTabsToClose)),
      ],
      { maxCommands: 12 }
    ),
  });
}

async function runPaneSeedScenario(scenario: {
  conversations: SeedConversation[];
  preloaded: boolean;
  commands: Iterable<fc.AsyncCommand<SeedModel, SeedWorld>>;
}): Promise<void> {
  const world: SeedWorld = {
    conversations: scenario.conversations,
    preloaded: scenario.preloaded,
    persisted: new PersistedLayout(),
    session: null,
  };
  const model: SeedModel = { conversations: scenario.conversations, open: null, stored: null };
  try {
    await new ReopenCommand().run(model, world);
    await fc.asyncModelRun(() => ({ model, real: world }), scenario.commands);
  } finally {
    world.session?.layout.dispose();
  }
}

describe('TaskComposition pane seeding (property)', () => {
  it('reopens persisted tabs and seeds only the initial conversation of a fresh task', async () => {
    await fc.assert(fc.asyncProperty(paneSeedScenarioArb(2), runPaneSeedScenario));
  });
});
