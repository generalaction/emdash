import { describe, expect, it, vi } from 'vitest';
import { TaskComposition } from '@core/features/workbench/api/browser/task-composition';

// A macrotask (a zero-delay timer) runs only once the microtask queue is empty, so waiting for one
// drains every pending microtask, however long the chain.
const drainMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type Conversation = { isInitialConversation: boolean; data: { type: 'acp' | 'pty' } };

function createHarness(options: {
  conversations: [string, Conversation][];
  tabOrder?: string[];
  spaceReady?: Promise<void>;
}) {
  const open = vi.fn();
  const hydrate = vi.fn(async () => {});
  const load = vi.fn(async () => {});
  const taskView = Object.create(TaskComposition.prototype) as TaskComposition;
  Object.defineProperties(taskView, {
    _paneHydrated: { value: false, writable: true },
    _conversations: {
      value: { list: { load }, conversations: new Map(options.conversations) },
    },
    space: { value: { ready: options.spaceReady ?? Promise.resolve() } },
    paneLayout: {
      value: { hydrate, open, focusedPane: { tabOrder: options.tabOrder ?? [] } },
    },
  });
  const seed = () =>
    (
      taskView as unknown as { hydrateAndSeedPaneLayout(): Promise<void> }
    ).hydrateAndSeedPaneLayout();
  return { open, hydrate, seed };
}

// 378302cbb8, renderer half: opening a freshly created task showed no tab — the
// initial conversation was not opened once the (empty) persisted layout loaded. Its
// main-process half (createTask marking the conversation initial) is not tested here.
// The ready-ordering case below guards 5ecef4b372 (layout restore gated on hydration).
describe('TaskComposition initial conversation tab', () => {
  it.each([
    ['acp', 'acp-chat'],
    ['pty', 'conversation'],
  ] as const)(
    'opens the initial %s conversation when the restored layout is empty',
    async (type, tab) => {
      const harness = createHarness({
        conversations: [
          ['other', { isInitialConversation: false, data: { type } }],
          ['initial', { isInitialConversation: true, data: { type } }],
        ],
      });

      await harness.seed();

      expect(harness.hydrate).toHaveBeenCalledOnce();
      expect(harness.open).toHaveBeenCalledExactlyOnceWith(
        tab,
        { conversationId: 'initial' },
        { preview: false }
      );
    }
  );

  it('keeps a restored layout instead of reopening the initial conversation', async () => {
    const harness = createHarness({
      conversations: [['initial', { isInitialConversation: true, data: { type: 'acp' } }]],
      tabOrder: ['restored-tab'],
    });

    await harness.seed();

    expect(harness.open).not.toHaveBeenCalled();
  });

  it('restores the persisted layout only after the task subject space is ready', async () => {
    let ready!: () => void;
    const harness = createHarness({
      conversations: [['initial', { isInitialConversation: true, data: { type: 'acp' } }]],
      spaceReady: new Promise<void>((resolve) => (ready = resolve)),
    });

    const seeded = harness.seed();
    await drainMicrotasks();
    expect(harness.hydrate).not.toHaveBeenCalled();
    expect(harness.open).not.toHaveBeenCalled();

    ready();
    await seeded;
    expect(harness.hydrate).toHaveBeenCalledOnce();
  });
});
