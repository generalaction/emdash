import { describe, expect, it, vi } from 'vitest';
import { TaskComposition } from '@core/features/workbench/api/browser/task-composition';

// A macrotask (a zero-delay timer) runs only once the microtask queue is empty, so waiting for one
// drains every pending microtask, however long the chain.
const drainMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type Conversation = { isInitialConversation: boolean; data: { type: 'acp' | 'pty' } };

function createHarness(options: {
  conversations: [string, Conversation][];
  /** Tabs of the stored layout; omit it for a task that has no stored layout yet. */
  tabOrder?: string[];
  spaceReady?: Promise<void>;
  load?: Promise<void>;
}) {
  let hydrating = false;
  let disposed = false;
  const queued: Array<{ kind: string; args: Record<string, unknown> }> = [];
  const tabOrder = [...(options.tabOrder ?? [])];
  let activeTab: string | undefined = tabOrder.at(-1);
  const openedTabIds: string[] = [];
  const open = vi.fn((kind: string, args: Record<string, unknown>) => {
    if (disposed) return;
    if (hydrating) {
      queued.push({ kind, args });
      return;
    }
    const tabId = String(args.conversationId ?? kind);
    tabOrder.push(tabId);
    activeTab = tabId;
    openedTabIds.push(tabId);
  });
  const prepareHydration = vi.fn(() => {
    hydrating = true;
  });
  const hydrate = vi.fn(async () => {
    hydrating = false;
    for (const request of queued.splice(0)) open(request.kind, request.args);
    return options.tabOrder !== undefined;
  });
  const releasePendingOpens = vi.fn(() => {
    hydrating = false;
    for (const request of queued.splice(0)) open(request.kind, request.args);
  });
  const load = vi.fn(async () => await options.load);
  const taskView = Object.create(TaskComposition.prototype) as TaskComposition;
  Object.defineProperties(taskView, {
    _paneHydrated: { value: false, writable: true },
    _conversations: {
      value: { list: { load }, conversations: new Map(options.conversations) },
    },
    space: { value: { ready: options.spaceReady ?? Promise.resolve() } },
    paneLayout: {
      value: {
        prepareHydration,
        releasePendingOpens,
        hydrate,
        open,
        focusedPane: {
          get tabOrder() {
            return tabOrder;
          },
          get resolvedActiveTabId() {
            return activeTab;
          },
        },
      },
    },
  });
  const seed = () =>
    (
      taskView as unknown as { hydrateAndSeedPaneLayout(): Promise<void> }
    ).hydrateAndSeedPaneLayout();
  return {
    open,
    hydrate,
    load,
    prepareHydration,
    releasePendingOpens,
    openedTabIds,
    tabOrder,
    get activeTab() {
      return activeTab;
    },
    seed,
    dispose() {
      disposed = true;
      queued.splice(0);
    },
  };
}

// 378302cbb8, renderer half: opening a freshly created task showed no tab — the
// initial conversation was not opened once the task turned out to have no stored layout. Its
// main-process half (createTask marking the conversation initial) is not tested here.
// The ready-ordering case below guards 5ecef4b372 (layout restore gated on hydration).
describe('TaskComposition initial conversation tab', () => {
  it.each([
    ['acp', 'acp-chat'],
    ['pty', 'conversation'],
  ] as const)('opens the initial %s conversation when no layout is stored', async (type, tab) => {
    const harness = createHarness({
      conversations: [
        ['other', { isInitialConversation: false, data: { type } }],
        ['initial', { isInitialConversation: true, data: { type } }],
      ],
    });

    await harness.seed();

    expect(harness.prepareHydration).toHaveBeenCalledOnce();
    expect(harness.hydrate).toHaveBeenCalledOnce();
    expect(harness.open).toHaveBeenCalledExactlyOnceWith(
      tab,
      { conversationId: 'initial' },
      { preview: false }
    );
  });

  it('keeps a restored layout instead of reopening the initial conversation', async () => {
    const harness = createHarness({
      conversations: [['initial', { isInitialConversation: true, data: { type: 'acp' } }]],
      tabOrder: ['restored-tab'],
    });

    await harness.seed();

    expect(harness.prepareHydration).toHaveBeenCalledOnce();
    expect(harness.open).not.toHaveBeenCalled();
  });

  it.each(['acp', 'pty'] as const)(
    'keeps a stored empty layout empty instead of reopening the initial %s conversation',
    async (type) => {
      const harness = createHarness({
        conversations: [['initial', { isInitialConversation: true, data: { type } }]],
        tabOrder: [],
      });

      await harness.seed();

      expect(harness.hydrate).toHaveBeenCalledOnce();
      expect(harness.open).not.toHaveBeenCalled();
      expect(harness.tabOrder).toEqual([]);
    }
  );

  it.each([
    ['no stored layout', undefined, ['initial']],
    ['a stored empty layout', [], []],
  ])('retries after a failed restore with %s', async (_name, tabOrder, expected) => {
    const harness = createHarness({
      conversations: [['initial', { isInitialConversation: true, data: { type: 'acp' } }]],
      tabOrder,
    });
    harness.hydrate.mockRejectedValueOnce(new Error('layout unavailable'));

    await expect(harness.seed()).rejects.toThrow('layout unavailable');
    expect(harness.releasePendingOpens).toHaveBeenCalledOnce();
    expect(harness.open).not.toHaveBeenCalled();

    await harness.seed();
    expect(harness.hydrate).toHaveBeenCalledTimes(2);
    expect(harness.tabOrder).toEqual(expected);
  });

  it('restores the persisted layout only after the task subject space is ready', async () => {
    let ready!: () => void;
    const harness = createHarness({
      conversations: [['initial', { isInitialConversation: true, data: { type: 'acp' } }]],
      spaceReady: new Promise<void>((resolve) => (ready = resolve)),
    });

    const seeded = harness.seed();
    await drainMicrotasks();
    expect(harness.prepareHydration).toHaveBeenCalledOnce();
    expect(harness.hydrate).not.toHaveBeenCalled();
    expect(harness.open).not.toHaveBeenCalled();

    ready();
    await seeded;
    expect(harness.hydrate).toHaveBeenCalledOnce();
  });

  it('keeps only the tab opened while loading when no layout is stored', async () => {
    let resolveLoad!: () => void;
    const harness = createHarness({
      conversations: [['initial', { isInitialConversation: true, data: { type: 'acp' } }]],
      load: new Promise<void>((resolve) => (resolveLoad = resolve)),
    });

    const seeded = harness.seed();
    await drainMicrotasks();
    harness.open('browser', { conversationId: 'opened-during-load' });
    resolveLoad();
    await seeded;

    expect(harness.tabOrder).toEqual(['opened-during-load']);
  });

  it('queues a tab opened while conversations load and restores it exactly once', async () => {
    let resolveLoad!: () => void;
    const harness = createHarness({
      conversations: [['initial', { isInitialConversation: true, data: { type: 'acp' } }]],
      tabOrder: ['restored'],
      load: new Promise<void>((resolve) => (resolveLoad = resolve)),
    });

    const seeded = harness.seed();
    await drainMicrotasks();
    harness.open('browser', { conversationId: 'opened-during-load' });
    expect(harness.openedTabIds).toEqual([]);

    resolveLoad();
    await seeded;

    expect(harness.openedTabIds).toEqual(['opened-during-load']);
    expect(harness.tabOrder).toEqual(['restored', 'opened-during-load']);
    expect(harness.activeTab).toBe('opened-during-load');
  });
});
