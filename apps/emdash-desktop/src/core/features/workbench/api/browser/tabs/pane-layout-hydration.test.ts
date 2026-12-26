import fc from 'fast-check';
import { $mobx, comparer, getObserverTree, reaction, type IReactionDisposer } from 'mobx';
import { describe, expect, it, vi } from 'vitest';
import type { TabEntry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { paneDropTargetId } from '@core/primitives/workbench-shell/browser/tabs/pane-drop-target';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import type { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import type {
  PaneLayoutSnapshotDocument,
  PaneLayoutSnapshotMemento,
} from '@core/primitives/workbench-shell/browser/tabs/persistence';

type Mount = 'single' | 'multi';
type State = { name: string; session: string };
type SavedTab = { kind: Mount; name: string; preview?: boolean };
type Failure = 'memento' | 'saved tab';

/** Memento that becomes ready, or fails, when the test says so. */
class Memento implements PaneLayoutSnapshotMemento {
  ready!: Promise<void>;
  hasStoredValue: boolean;
  private readonly persistDisposers: IReactionDisposer[] = [];
  resolve!: () => void;
  reject!: (error: Error) => void;

  constructor(private value: PaneLayoutSnapshotDocument | undefined) {
    this.hasStoredValue = value !== undefined;
    this.load();
  }

  /** The number of `autoPersist` reactions that have not been disposed. */
  get persisting(): number {
    return this.persistDisposers.filter((dispose) => !dispose[$mobx].isDisposed).length;
  }

  load(): void {
    this.ready = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  read(): PaneLayoutSnapshotDocument {
    return this.value ?? { version: '2', groups: [], activeGroupId: '' };
  }

  autoPersist(read: () => PaneLayoutSnapshotDocument): IReactionDisposer {
    const dispose = reaction(
      read,
      (value) => {
        this.value = value;
        this.hasStoredValue = true;
      },
      { equals: comparer.structural }
    );
    this.persistDisposers.push(dispose);
    return dispose;
  }
}

/**
 * A layout with one provider per mount kind. Like the Browser provider, every open creates a
 * session in `onBeforeOpen`, a restored tab brings its own back, and `dispose` ends it.
 */
function harness(savedTabs?: SavedTab[]) {
  const created: string[] = [];
  const live: string[] = [];
  let brokenTabId: string | undefined;
  const provider = <K extends Mount>(mount: K) => ({
    kind: mount,
    mount,
    resourceKey: (state: State) => (mount === 'single' ? state.name : state.session),
    onBeforeOpen: (args: { name: string }): State => {
      const session = `${mount}-${created.length + 1}`;
      created.push(session);
      return { name: args.name, session };
    },
    initialize(entry: TabEntry<State>) {
      if (entry.tabId === brokenTabId) throw new Error('unavailable');
      live.push(entry.state.session);
      return { dispose() {} };
    },
    dispose(entry: TabEntry<State>) {
      expect(live).toContain(entry.state.session);
      live.splice(live.indexOf(entry.state.session), 1);
    },
    TabBarItem: () => null,
    TabBarItemDragPreview: () => null,
    TabContent: () => null,
  });
  const memento = new Memento(
    savedTabs && {
      version: '2',
      groups: [
        {
          groupId: 'saved',
          tabManager: {
            tabs: savedTabs.map(({ kind, name, preview = false }) => ({
              kind,
              tabId: `saved-${kind}-${name}`,
              isPreview: preview,
              name,
              session: `saved-session-${kind}-${name}`,
            })),
            activeTabId: savedTabs[0] && `saved-${savedTabs[0].kind}-${savedTabs[0].name}`,
          },
        },
      ],
      activeGroupId: 'saved',
    }
  );
  const onActiveTabChange = vi.fn();
  const onPaneDestroyed = vi.fn();
  const layout = new PaneLayoutStore(
    createTabRegistry([provider('single'), provider('multi')]),
    { viewId: 'view' },
    memento,
    { onActiveTabChange, onPaneDestroyed }
  );
  const entries = () =>
    layout.groups.flatMap(({ pane }) => pane.tabOrder.map((id) => pane.entries.get(id)!));
  return {
    layout,
    memento,
    created,
    live,
    onActiveTabChange,
    onPaneDestroyed,
    entries,
    names: () => entries().map((entry) => (entry.state as State).name),
    /** Runs one restore that fails: the memento does, or the last saved tab. */
    async failRestore(failure: Failure) {
      const last = savedTabs?.at(-1);
      const hydrated = layout.hydrate();
      if (failure === 'memento' || !last) memento.reject(new Error('unavailable'));
      else {
        brokenTabId = `saved-${last.kind}-${last.name}`;
        memento.resolve();
      }
      await expect(hydrated).rejects.toThrow('unavailable');
      brokenTabId = undefined;
      memento.load();
    },
    async restore() {
      const hydrated = layout.hydrate();
      memento.resolve();
      await hydrated;
    },
  };
}

describe.each(['single', 'multi'] as const)('tabs opened before the restore (%s mount)', (kind) => {
  const saved = [{ kind, name: 'saved' }];

  it('keeps an already open tab once, next to the saved tabs, and active', async () => {
    const h = harness(saved);
    h.layout.prepareHydration();
    h.layout.open(kind, { name: 'opened' });
    h.layout.releasePendingOpens();
    expect(h.names()).toEqual(['opened']);

    await h.restore();

    expect(h.names()).toEqual(['saved', 'opened']);
    expect(h.layout.focusedPane.activeEntry?.state).toMatchObject({ name: 'opened' });
    expect(h.live).toHaveLength(2);
    h.layout.dispose();
    expect(h.live).toEqual([]);
  });

  it('opens a tab that was still queued once', async () => {
    const h = harness(saved);
    const hydrated = h.layout.hydrate();
    h.layout.open(kind, { name: 'queued' });
    expect(h.names()).toEqual([]);
    h.memento.resolve();
    await hydrated;

    expect(h.names()).toEqual(['saved', 'queued']);
    expect(h.created).toHaveLength(1);
    h.layout.dispose();
  });

  it('keeps a tab closed that was closed before the restore', async () => {
    const h = harness(saved);
    h.layout.open(kind, { name: 'kept' });
    h.layout.open(kind, { name: 'closed' });
    h.layout.focusedPane.closeTab(h.layout.focusedPane.resolvedActiveTabId!);

    await h.restore();

    expect(h.names()).toEqual(['saved', 'kept']);
    expect(h.live).toHaveLength(2);
    h.layout.dispose();
  });

  it('leaves open tabs alone when there is no saved layout', async () => {
    const h = harness();
    h.layout.open(kind, { name: 'opened' });
    const [entry] = h.entries();

    await h.restore();

    expect(h.entries()).toEqual([entry]);
    expect(h.created).toHaveLength(1);
    h.layout.dispose();
  });

  it('neither overwrites nor repeats tabs when persistence starts after a failed load', async () => {
    const h = harness(saved);
    h.layout.prepareHydration();
    // Loading failed before hydrate() ran: the owner releases the queue and carries on.
    h.layout.releasePendingOpens();
    h.layout.startPersistence();
    h.layout.open(kind, { name: 'opened' });
    h.layout.open(kind, { name: 'closed' });
    h.layout.stopPersistence();
    h.layout.focusedPane.closeTab(h.layout.focusedPane.resolvedActiveTabId!);

    await h.restore();

    expect(h.names()).toEqual(['saved', 'opened']);
    h.layout.startPersistence();
    h.layout.open(kind, { name: 'later' });
    expect(h.memento.read().groups[0]!.tabManager.tabs.map((tab) => tab.name)).toEqual([
      'saved',
      'opened',
      'later',
    ]);
    h.layout.dispose();
  });

  it('keeps a pinned preview when another preview was opened after it', async () => {
    const h = harness(saved);
    h.layout.open(kind, { name: 'replaced' }, { preview: true });
    h.layout.open(kind, { name: 'pinned' }, { preview: true });
    h.layout.focusedPane.pin(h.layout.focusedPane.resolvedActiveTabId!);
    h.layout.open(kind, { name: 'preview' }, { preview: true });

    await h.restore();

    expect(h.names()).toEqual(['saved', 'pinned', 'preview']);
    expect(h.entries().map((entry) => entry.isPreview)).toEqual([false, false, true]);
    h.layout.dispose();
  });

  it('keeps the tab active that was active before the restore', async () => {
    const h = harness(saved);
    h.layout.open(kind, { name: 'first' });
    h.layout.open(kind, { name: 'second' });
    h.layout.focusedPane.setActiveTab(h.layout.focusedPane.tabOrder[0]!);

    await h.restore();

    expect(h.names()).toEqual(['saved', 'first', 'second']);
    expect(h.layout.focusedPane.activeEntry?.state).toMatchObject({ name: 'first' });
    h.layout.dispose();
  });

  it('keeps the open tabs as they are when a saved tab cannot be restored', async () => {
    const h = harness([...saved, { kind, name: 'broken' }]);
    h.layout.open(kind, { name: 'opened' });
    const [opened] = h.entries();

    await h.failRestore('saved tab');

    expect(h.entries()).toHaveLength(1);
    expect(h.layout.focusedPane.activeEntry).toBe(opened);
    expect(h.live).toEqual(h.created);
    h.layout.dispose();
    expect(h.live).toEqual([]);
  });

  it('replaces the saved preview with an opened one', async () => {
    const h = harness([...saved, { kind, name: 'preview', preview: true }, { kind, name: 'last' }]);
    h.layout.open(kind, { name: 'opened' }, { preview: true });

    await h.restore();

    expect(h.names()).toEqual(['saved', 'opened', 'last']);
    expect(h.layout.focusedPane.activeEntry?.state).toMatchObject({ name: 'opened' });
    expect(h.live).toHaveLength(3);
    h.layout.open(kind, { name: 'next' }, { preview: true });
    h.layout.focusedPane.reopenClosedTab();
    expect(h.names()).toEqual(['saved', 'next', 'last']);
    h.layout.dispose();
    expect(h.live).toEqual([]);
  });

  it.each(['memento', 'saved tab'] as const)(
    'restores on the next try and saves nothing before it when the %s fails',
    async (failure) => {
      const h = harness(saved);
      const stored = h.memento.read();
      h.layout.open(kind, { name: 'opened' });
      h.layout.prepareHydration();
      h.layout.open(kind, { name: 'queued' });
      await h.failRestore(failure);
      expect(h.names()).toEqual(['opened', 'queued']);

      h.layout.startPersistence();
      h.layout.open(kind, { name: 'later' });
      expect(h.memento.read()).toBe(stored);

      await h.restore();

      expect(h.names()).toEqual(['saved', 'opened', 'queued', 'later']);
      expect(h.live).toHaveLength(4);
      h.layout.startPersistence();
      h.layout.open(kind, { name: 'last' });
      expect(h.memento.read().groups[0]!.tabManager.tabs).toHaveLength(5);
      h.layout.dispose();
    }
  );

  it('puts a tab opened to the right beside the saved pane', async () => {
    const h = harness(saved);
    h.layout.open(kind, { name: 'right' }, { target: 'right' });

    await h.restore();

    expect(h.layout.groups.map(({ pane }) => pane.tabOrder.length)).toEqual([1, 1]);
    expect(h.layout.focusedPane.activeEntry?.state).toMatchObject({ name: 'right' });
    h.layout.dispose();
  });
});

describe('mount kinds across the restore', () => {
  it('keeps the same multi tab and session instead of opening a second one', async () => {
    const h = harness([
      { kind: 'multi', name: 'other' },
      { kind: 'multi', name: 'target' },
    ]);
    h.layout.prepareHydration();
    h.layout.open('multi', { name: 'target' });
    h.layout.releasePendingOpens();
    const [opened] = h.entries();
    h.onActiveTabChange.mockClear();

    await h.restore();

    // A saved multi tab of the same name is another tab, so three are right.
    expect(h.layout.focusedPane.tabOrder).toEqual([
      'saved-multi-other',
      'saved-multi-target',
      opened!.tabId,
    ]);
    expect(h.layout.focusedPane.activeEntry).toBe(opened);
    expect(h.created).toEqual(['multi-1']);
    expect(h.onActiveTabChange).not.toHaveBeenCalled();
    h.layout.dispose();
    expect(h.live).toEqual([]);
  });

  it('keeps two deliberate multi opens as two tabs', async () => {
    const h = harness([{ kind: 'multi', name: 'saved' }]);
    h.layout.open('multi', { name: 'same' });
    h.layout.open('multi', { name: 'same' });
    const opened = h.layout.focusedPane.tabOrder.slice();

    await h.restore();

    expect(h.layout.focusedPane.tabOrder).toEqual(['saved-multi-saved', ...opened]);
    expect(h.created).toHaveLength(2);
    h.layout.dispose();
  });

  it('shows a single tab once when it is saved, already open and opened again', async () => {
    const h = harness([
      { kind: 'single', name: 'target' },
      { kind: 'single', name: 'other' },
    ]);
    h.layout.open('single', { name: 'target' });
    h.layout.open('single', { name: 'target' });

    await h.restore();

    expect(h.layout.focusedPane.tabOrder).toEqual(['saved-single-target', 'saved-single-other']);
    expect(h.layout.focusedPane.resolvedActiveTabId).toBe('saved-single-target');
    h.layout.dispose();
  });

  it('resolves a single tab again, because its workspace may only be known after the restore', async () => {
    const ctx: { viewId: string; root?: string } = { viewId: 'view' };
    const registry = createTabRegistry([
      {
        kind: 'file',
        mount: 'single',
        resourceKey: (state: { path: string }) => state.path,
        onBeforeOpen: (args: { path: string }) => ({ path: `${ctx.root ?? ''}${args.path}` }),
        initialize: () => ({ dispose() {} }),
        dispose() {},
        TabBarItem: () => null,
        TabBarItemDragPreview: () => null,
        TabContent: () => null,
      },
    ]);
    const memento = new Memento({
      version: '2',
      groups: [
        {
          groupId: 'saved',
          tabManager: {
            tabs: [{ kind: 'file', tabId: 'saved', isPreview: false, path: '/repo/a.ts' }],
          },
        },
      ],
      activeGroupId: 'saved',
    });
    const layout = new PaneLayoutStore(registry, ctx, memento);
    layout.open('file', { path: 'a.ts' });
    ctx.root = '/repo/';
    memento.resolve();
    await layout.hydrate();

    expect(layout.focusedPane.tabOrder).toEqual(['saved']);
    layout.dispose();
  });

  it.each([
    { name: 'retries a tab after the restore that could not open before it', before: false },
    { name: 'tries a tab once that cannot open during the restore', before: true },
  ])('$name', async ({ before }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let available = before;
    const registry = createTabRegistry([
      {
        kind: 'diff',
        mount: 'single',
        resourceKey: (state: { path: string }) => state.path,
        initialize: () => {
          if (!available) throw new Error('unavailable');
          return { dispose() {} };
        },
        dispose() {},
        TabBarItem: () => null,
        TabBarItemDragPreview: () => null,
        TabContent: () => null,
      },
    ]);
    const memento = new Memento({
      version: '2',
      groups: [{ groupId: 'saved', tabManager: { tabs: [] } }],
      activeGroupId: 'saved',
    });
    const layout = new PaneLayoutStore(registry, { viewId: 'view' }, memento);
    layout.prepareHydration();
    layout.open('diff', { path: 'a.ts' });
    layout.releasePendingOpens();
    expect(layout.focusedPane.tabOrder).toHaveLength(before ? 1 : 0);

    available = !before;
    memento.resolve();
    await layout.hydrate();

    expect(layout.focusedPane.tabOrder).toHaveLength(before ? 0 : 1);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
    layout.dispose();
  });
});

type Step =
  | { type: 'open'; kind: Mount; name: string; right: boolean }
  | { type: 'close'; index: number }
  | { type: 'focus'; index: number }
  | { type: 'pause' }
  | { type: 'release' }
  | { type: 'persist' };

const nameArb = fc.constantFrom('a', 'b', 'c');
const mountArb = fc.constantFrom<Mount>('single', 'multi');
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant('open' as const),
      kind: mountArb,
      name: nameArb,
      right: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('close' as const), index: fc.nat(9) }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('focus' as const), index: fc.nat(9) }) },
  { weight: 1, arbitrary: fc.constant({ type: 'pause' as const }) },
  { weight: 2, arbitrary: fc.constant({ type: 'release' as const }) },
  { weight: 1, arbitrary: fc.constant({ type: 'persist' as const }) }
);
const savedArb = fc.option(
  fc.uniqueArray(fc.record({ kind: mountArb, name: nameArb }), {
    selector: ({ kind, name }) => `${kind}:${name}`,
    maxLength: 4,
  }),
  { nil: undefined }
);

const stepsArb = fc.array(stepArb, { maxLength: 12 });
const failureArb = fc.option(fc.constantFrom<Failure>('memento', 'saved tab'), { nil: undefined });

/**
 * Law: whatever is opened, queued, closed and focused before the restore, afterwards the layout
 * holds every saved tab, every open tab and every queued tab exactly once. Single tabs count per
 * name, multi tabs per open. Each open runs its provider once for a multi tab, and the live
 * sessions are exactly those of the tabs on screen. A restore that fails in between changes
 * nothing, and the saved layout is not written before a restore succeeds.
 */
it('keeps every tab exactly once for any steps before the restore (property)', async () => {
  await fc.assert(
    fc.asyncProperty(savedArb, stepsArb, failureArb, stepsArb, async (saved, steps, fail, more) => {
      const h = harness(saved);
      const stored = h.memento.read();
      let paused = false;
      let queue: Array<{ kind: Mount; name: string }> = [];
      let multiOpens = 0;
      const play = (step: Step) => {
        if (step.type === 'open') {
          if (step.kind === 'multi') multiOpens += 1;
          h.layout.open(
            step.kind,
            { name: step.name },
            { target: step.right ? 'right' : 'active' }
          );
          if (paused) queue.push(step);
        } else if (step.type === 'close' || step.type === 'focus') {
          const entry = h.entries()[step.index % Math.max(1, h.entries().length)];
          const group = h.layout.groups.find(({ pane }) => entry && pane.entries.has(entry.tabId));
          if (!entry || !group) return;
          if (step.type === 'close') group.pane.closeTab(entry.tabId);
          else {
            h.layout.setActiveGroup(group.paneId);
            group.pane.setActiveTab(entry.tabId);
          }
        } else if (step.type === 'pause') {
          h.layout.prepareHydration();
          paused = true;
        } else if (step.type === 'release') {
          h.layout.releasePendingOpens();
          paused = false;
          queue = [];
        } else h.layout.startPersistence();
      };
      steps.forEach(play);
      if (fail) {
        await h.failRestore(fail);
        paused = false;
        queue = [];
        more.forEach(play);
      }
      expect(h.memento.read()).toEqual(stored);

      const label = (kind: string, name: string) => `${kind}:${name}`;
      const before = h.entries();
      const multiBefore = before.filter((entry) => entry.kind === 'multi').map((e) => e.tabId);
      const all = [
        ...(saved ?? []).map(({ kind, name }) => label(kind, name)),
        ...before.map((entry) => label(entry.kind, (entry.state as State).name)),
        ...queue.map(({ kind, name }) => label(kind, name)),
      ];
      const expected = [
        ...all.filter((tab) => tab.startsWith('multi')),
        ...new Set(all.filter((tab) => tab.startsWith('single'))),
      ];

      await h.restore();

      const after = h.entries();
      expect(after.map((entry) => label(entry.kind, (entry.state as State).name)).sort()).toEqual(
        expected.sort()
      );
      expect(after.map((entry) => entry.tabId)).toEqual(expect.arrayContaining(multiBefore));
      expect([...h.live].sort()).toEqual(
        after.map((entry) => (entry.state as State).session).sort()
      );
      expect(h.created.filter((session) => session.startsWith('multi'))).toHaveLength(multiOpens);
      h.layout.dispose();
      expect(h.live).toEqual([]);
    }),
    { numRuns: 500 }
  );
});

type Harness = ReturnType<typeof harness>;

/** Whether a reaction still watches the tabs of this pane. */
const isWatched = (pane: PaneStore) => !!getObserverTree(pane, 'tabOrder').observers?.length;

const twoPanes: PaneLayoutSnapshotDocument = {
  version: '2',
  groups: ['left', 'right'].map((groupId) => ({
    groupId,
    tabManager: {
      tabs: [
        {
          kind: 'multi',
          tabId: `tab-${groupId}`,
          isPreview: false,
          name: groupId,
          session: `session-${groupId}`,
        },
      ],
      activeTabId: `tab-${groupId}`,
    },
  })),
  activeGroupId: 'left',
};

/** Every call that can create, replace or release panes, tabs and reactions. */
const layoutCalls = {
  open: ({ layout }) => layout.open('multi', { name: 'opened' }),
  openRight: ({ layout }) => layout.open('single', { name: 'opened' }, { target: 'right' }),
  openPreview: ({ layout }) => layout.open('multi', { name: 'opened' }, { preview: true }),
  closeTab: ({ layout }) => layout.focusedPane.closeActiveTab(),
  reopenClosedTab: ({ layout }) => layout.focusedPane.reopenClosedTab(),
  splitRight: ({ layout }) => layout.splitRight(),
  insertPane: ({ layout }) => layout.insertPane(layout.activePaneId, 'left'),
  closePane: ({ layout }) => layout.closePane(layout.activePaneId),
  dropOnSplit: ({ layout }) =>
    layout.materializeDropDestination(
      paneDropTargetId({ kind: 'split', paneId: layout.activePaneId, side: 'right' })
    ),
  dragToSplit: ({ layout }) =>
    layout.handleDragEnd(
      layout.focusedPane.resolvedActiveTabId ?? '',
      paneDropTargetId({ kind: 'split', paneId: layout.groups[0]!.paneId, side: 'left' })
    ),
  setViewActive: ({ layout }) => layout.setViewActive(true),
  restoreSnapshot: ({ layout }) => layout.restoreSnapshot(twoPanes),
  prepareHydration: ({ layout }) => layout.prepareHydration(),
  releasePendingOpens: ({ layout }) => layout.releasePendingOpens(),
  hydrate: ({ layout }) => void layout.hydrate(),
  mementoReady: ({ memento }) => memento.resolve(),
  startPersistence: ({ layout }) => layout.startPersistence(),
  stopPersistence: ({ layout }) => layout.stopPersistence(),
  dispose: ({ layout }) => layout.dispose(),
} satisfies Record<string, (h: Harness) => unknown>;
type LayoutCall = keyof typeof layoutCalls;
const layoutCallNames = Object.keys(layoutCalls) as LayoutCall[];

describe('after dispose', () => {
  it.each(layoutCallNames)('%s creates and releases nothing', async (call) => {
    const h = harness([{ kind: 'multi', name: 'saved' }]);
    await h.restore();
    h.layout.open('multi', { name: 'closed' });
    h.layout.focusedPane.closeActiveTab();
    h.layout.open('multi', { name: 'opened' });
    h.layout.open('single', { name: 'right' }, { target: 'right' });
    h.layout.open('multi', { name: 'right' });
    h.onPaneDestroyed.mockClear();
    h.layout.dispose();
    expect(h.live).toEqual([]);
    const { created } = h;
    const createdBefore = [...created];
    const panes = h.layout.groups.map(({ pane }) => pane);

    layoutCalls[call](h);
    await Promise.resolve();

    expect(h.live).toEqual([]);
    expect(created).toEqual(createdBefore);
    expect(h.layout.groups.map(({ pane }) => pane)).toEqual(panes);
    expect(panes.filter(isWatched)).toEqual([]);
    expect(h.memento.persisting).toBe(0);
    expect(h.onPaneDestroyed).not.toHaveBeenCalled();
  });

  it.each(['before', 'during'] as const)(
    'neither restores nor persists when disposed %s hydrate()',
    async (moment) => {
      const h = harness([{ kind: 'multi', name: 'saved' }]);
      const stored = h.memento.read();
      if (moment === 'before') h.layout.dispose();
      const hydrated = h.layout.hydrate();
      if (moment === 'during') h.layout.dispose();
      h.memento.resolve();

      await expect(hydrated).resolves.toBe(false);
      h.layout.startPersistence();

      expect(h.live).toEqual([]);
      expect(h.memento.persisting).toBe(0);
      expect(h.memento.read()).toBe(stored);
    }
  );
});

describe('replaced panes', () => {
  it.each(['restoreSnapshot', 'hydrate'] as const)('are no longer watched after %s', async (by) => {
    const h = harness([{ kind: 'multi', name: 'saved' }]);
    h.layout.open('multi', { name: 'left' });
    h.layout.open('multi', { name: 'right' }, { target: 'right' });
    const replaced = h.layout.groups.map(({ pane }) => pane);
    expect(replaced.filter(isWatched)).toHaveLength(2);

    if (by === 'hydrate') await h.restore();
    else h.layout.restoreSnapshot(twoPanes);

    expect(replaced.filter(isWatched)).toEqual([]);
    h.layout.dispose();
    expect(h.live).toEqual([]);
  });

  it('cannot close the restored pane that has the same id', () => {
    const h = harness();
    h.layout.restoreSnapshot(twoPanes);
    const replaced = h.layout.groups[1]!.pane;
    h.layout.restoreSnapshot(twoPanes);

    replaced.closeTab('tab-right');

    expect(h.layout.groups.map(({ paneId }) => paneId)).toEqual(['left', 'right']);
    expect(h.live).toEqual(['session-left', 'session-right']);
    // The restored pane itself still closes with its last tab.
    h.layout.groups[1]!.pane.closeTab('tab-right');
    expect(h.layout.groups.map(({ paneId }) => paneId)).toEqual(['left']);
    h.layout.dispose();
    expect(h.live).toEqual([]);
  });

  it('stay in place and still close with their last tab when the restore fails', async () => {
    const h = harness([{ kind: 'multi', name: 'broken' }]);
    h.layout.open('multi', { name: 'left' });
    h.layout.open('multi', { name: 'right' }, { target: 'right' });
    const [left, right] = h.layout.groups.map(({ pane }) => pane);

    await h.failRestore('saved tab');

    expect(h.layout.groups.map(({ pane }) => pane)).toEqual([left, right]);
    right!.closeActiveTab();
    expect(h.layout.groups.map(({ pane }) => pane)).toEqual([left]);
    expect(h.live).toEqual(['multi-1']);
    h.layout.dispose();
  });
});

/**
 * Law: for any calls before and after dispose(), only the panes of the layout are ever watched,
 * and from dispose() on no tab, pane reaction or persistence is live.
 */
it('leaves nothing live after dispose for any calls around it (property)', async () => {
  const callsArb = fc.array(fc.constantFrom(...layoutCallNames), { maxLength: 12 });
  await fc.assert(
    fc.asyncProperty(callsArb, callsArb, async (before, after) => {
      const h = harness([{ kind: 'multi', name: 'saved' }]);
      const seen = new Set<PaneStore>();
      let disposed = false;
      for (const call of [...before, 'dispose' as const, ...after]) {
        layoutCalls[call](h);
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
        disposed ||= call === 'dispose';
        const current = h.layout.groups.map(({ pane }) => pane);
        for (const pane of current) seen.add(pane);
        const mayWatch = new Set<PaneStore>(disposed ? [] : current);
        expect([...seen].filter((pane) => isWatched(pane) && !mayWatch.has(pane))).toEqual([]);
        if (!disposed) continue;
        expect(h.live).toEqual([]);
        expect(h.memento.persisting).toBe(0);
      }
    })
  );
});
