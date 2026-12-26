import { err, ok, type Result } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { defineContract } from '@emdash/wire/rpc';
import { cell, expose } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationsContract } from '@core/features/conversations/api';
import { advertisedCommandProvider } from '@core/features/conversations/api/browser/chat/advertised-command-provider';
import { taskConversationStats } from '@core/features/conversations/api/browser/conversation-selectors';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { releaseAcpChatResourceManager } from '@core/features/conversations/browser/acp/acp-chat-resource-manager';
import { AcpChatStore } from '@core/features/conversations/browser/acp/acp-chat-store';
import { acpChatTabProvider } from '@core/features/conversations/browser/acp/acp-chat-tab-provider';
import { acpSubagentTabProvider } from '@core/features/conversations/browser/acp/acp-subagent-tab-provider';
import { conversationTabProvider } from '@core/features/conversations/browser/conversation-tab-provider';
import { releaseConversationSessionManager } from '@core/features/conversations/browser/stores/conversation-session-manager';
import { EditorViewStore } from '@core/features/editor/api/browser/task-editor/stores/editor-view-store';
import type { GitRepositoryStore } from '@core/features/source-control/api/browser/stores/git-repository-store';
import { PreviewServerStore } from '@core/features/tasks/api/browser/stores/preview-server-store';
import { TaskStore } from '@core/features/tasks/api/browser/stores/task-store';
import { mapTaskRowToTask } from '@core/features/tasks/api/node/utils/utils';
import type { TerminalManagerStore } from '@core/features/terminals/api/browser/task-terminal/terminal-manager';
import { TaskComposition } from '@core/features/workbench/api/browser/task-composition';
import type { ConversationEvent } from '@core/primitives/conversations/api';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { tasks as taskRows } from '@core/services/app-db/node/schema';
import { deleteConversation } from './deleteConversation';
import { conversationWireEvents } from './event-host';
import { getConversationsForTask } from './getConversationsForTask';
import { linkConversationToTask } from './link-conversation-to-task';

// Keep the real task, conversation contribution, pane engine, tab providers and Wire
// transport. No DOM, provider process or unrelated task contributions are needed.
vi.mock('@core/manifests/browser/task-scoped-stores', async () => ({
  taskStoreContributions: (
    await import('@core/features/conversations/contributions/browser/task-stores')
  ).conversationTaskStoreContributions,
}));
vi.mock('@core/manifests/browser/task-persistent-stores', () => ({
  taskPersistentStoreContributions: [],
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  getProjectHostAccess: () => undefined,
  getProjectStore: () => undefined,
  asAvailableProject: () => undefined,
}));
vi.mock('@core/primitives/navigation/browser/navigation-selectors', () => ({
  getNavigation: () => ({
    currentRef: { viewId: 'machines', params: {} },
    attachParticipant: () => () => {},
    reportLocation() {},
  }),
}));
vi.mock('@core/features/workspaces/api/browser/stores/workspace-registry', () => ({
  workspaceRegistry: {
    acquire: ({ path }: { path: string }) => ({
      path,
      get: () => ({
        isLoading: true,
        stagedFileChanges: [],
        unstagedFileChanges: [],
        bindSession() {},
        unbindSession() {},
      }),
    }),
    release() {},
  },
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskPrAssociationStore: () => ({ state: { kind: 'unknown' }, pullRequests: [] }),
}));
vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({}),
}));
vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => wire.client,
}));
vi.mock('../browser/acp/acp-chat-panel', () => ({ AcpChatPanel: () => null }));
vi.mock('../browser/acp/acp-subagent-panel', () => ({ AcpSubagentPanel: () => null }));
vi.mock('../browser/acp/acp-subagent-store', () => ({
  AcpSubagentStore: class {
    constructor(
      readonly conversationId: string,
      readonly sessionId: string,
      readonly projectId: string,
      readonly taskId: string
    ) {}
    bootstrap() {}
    dispose() {}
  },
}));
vi.mock('../browser/conversations-panel', () => ({ ConversationsPanel: () => null }));
vi.mock('../browser/conversation-tab-item', () => ({
  ConversationTabBarItem: () => null,
  ConversationTabBarItemDragPreview: () => null,
}));
vi.mock('@core/features/conversations/api/browser/chat/shared-chat-context', () => ({
  getSharedChatContext: () => ({}),
}));
vi.mock('@core/features/conversations/api/browser/chat/chat-ui-runtime', () => ({
  getChatUiRuntime: () => ({ createChatState: () => ({ dispose() {} }) }),
}));
vi.mock('@core/primitives/mementos/browser', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getMementoClient: () => ({
    subject: () => ({
      ready: Promise.resolve(),
      isHydrated: true,
      handle: (definition: { default: unknown }) => ({
        autoPersist: () => () => {},
        value: definition.default,
        ready: Promise.resolve(),
      }),
      release: async () => {},
    }),
  }),
}));
const bootstrap = vi.fn();
const markSeen = vi.fn();
const deleteHostRecord = vi.fn(async (): Promise<Result<void, { type: string }>> => ok(undefined));
const killTmuxSessions = vi.fn(async (_input: { sessionIdentities: string[] }) => {});
let listGate: Promise<void> | undefined;
const contract = defineContract({
  events: conversationsContract.events,
  linkConversationToTask: conversationsContract.linkConversationToTask,
  deleteConversation: conversationsContract.deleteConversation,
  getConversationsForTask: conversationsContract.getConversationsForTask,
  hydrateConversation: conversationsContract.hydrateConversation,
  dehydrateConversation: conversationsContract.dehydrateConversation,
  markConversationSeen: conversationsContract.markConversationSeen,
  acp: defineContract({ sessions: conversationsContract.acp.sessions }),
  tui: defineContract({ sessions: conversationsContract.tui.sessions }),
});
let fixture: Awaited<ReturnType<typeof openFixture>>;
function testWire() {
  return createTestWire(contract, {
    events: conversationWireEvents,
    linkConversationToTask: (input) => linkConversationToTask(fixture.db, input),
    deleteConversation: ({ projectId, taskId, conversationId }) =>
      deleteConversation(
        fixture.db,
        {
          client: async () =>
            ok({
              acp: { terminate: async () => {} },
              tuiAgents: { delete: async () => {} },
              terminals: { killTmuxSessions },
              conversations: { delete: deleteHostRecord },
            }),
        },
        projectId,
        taskId,
        conversationId,
        { capture() {} }
      ),
    getConversationsForTask: async ({ projectId, taskId }) => {
      await listGate;
      return getConversationsForTask(fixture.db, projectId, taskId);
    },
    hydrateConversation: () => ok(undefined),
    dehydrateConversation: () => ok(undefined),
    markConversationSeen: markSeen,
    acp: { sessions: expose(contract.acp.sessions, { list: () => cell({}) }) },
    tui: { sessions: expose(contract.tui.sessions, { list: () => cell({}) }) },
  });
}
let wire: ReturnType<typeof testWire>;
const tasks: TaskStore[] = [];
const layouts: PaneLayoutStore[] = [];
const events: ConversationEvent[] = [];
let offEvents: () => void;
const a = { projectId: 'p', taskId: 'a' };
const b = { projectId: 'p', taskId: 'b' };
const c = { projectId: 'q', taskId: 'c' };
const link = (to: typeof a) =>
  wire.client.linkConversationToTask({ conversationId: 'chat', ...to });

beforeEach(async () => {
  vi.stubGlobal('window', {});
  vi.spyOn(AcpChatStore.prototype, 'bootstrap').mockImplementation(bootstrap);
  fixture = await openFixture('empty');
  fixture.sqlite.exec(`
    INSERT INTO projects (id, name) VALUES ('p', 'p'), ('q', 'q');
    INSERT INTO tasks (id, project_id, name, status)
    VALUES ('a','p','A','todo'), ('b','p','B','todo'), ('c','q','C','todo');
  `);
  wire = testWire();
  offEvents = await wire.client.events.subscribe(undefined, {
    onEvent: (event) => events.push(event),
  });
});
afterEach(async () => {
  for (const layout of layouts.splice(0)) layout.dispose();
  for (const task of tasks.splice(0)) {
    releaseConversationSessionManager(task.data.id);
    releaseAcpChatResourceManager(task.data.id);
    task.dispose();
  }
  offEvents();
  events.length = 0;
  await wire.dispose();
  fixture.close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function seed(owner: typeof a | null, type: 'acp' | 'pty' = 'acp', id = 'chat') {
  createConversationRegistry(fixture.db).register({
    id,
    projectId: owner?.projectId ?? null,
    taskId: owner?.taskId ?? null,
    provider: 'claude',
    title: `Title ${id}`,
    type,
    location: 'local',
    providerSessionId: `resume-${id}`,
    agentStatus: 'awaiting-input',
    agentStatusSeen: 0,
  });
}
function provisionTask(owner: typeof a, visible = false) {
  const row = fixture.db.select().from(taskRows).where(eq(taskRows.id, owner.taskId)).get()!;
  const task = mapTaskRowToTask(row);
  const store = new TaskStore(task, 'unprovisioned');
  tasks.push(store);
  store.transitionToProvisioned(task, '/repo', `workspace-${task.id}`);
  const manager = conversationRegistry.get(task.id)!;
  const layout = new PaneLayoutStore(
    createTabRegistry([acpChatTabProvider, acpSubagentTabProvider, conversationTabProvider]),
    { viewId: task.id, ...owner }
  );
  layouts.push(layout);
  layout.setViewActive(visible);
  return {
    store,
    manager,
    layout,
    pane: layout.focusedPane,
    stats: () => taskConversationStats(store),
  };
}

async function openTask(owner: typeof a, visible = false) {
  const task = provisionTask(owner, visible);
  await task.manager.list.load();
  return task;
}

describe('device-local task membership over Wire', () => {
  it('does not open a destination tab through the hydrated task composition', async () => {
    seed(a);
    seed(b, 'acp', 'keep');
    const target = await openTask(b);
    // No provider/preview/file processes. Keep the actual composition constructor,
    // workspace initialization, registered pane layout, and membership subscribers.
    vi.spyOn(PreviewServerStore.prototype, 'start').mockImplementation(() => {});
    const started = vi.spyOn(EditorViewStore.prototype, 'startFiles').mockImplementation(() => {});
    const composition = new TaskComposition(
      b.projectId,
      b.taskId,
      target.store.workspaceId!,
      target.store,
      { terminals: new Map() } as TerminalManagerStore,
      target.manager,
      {} as GitRepositoryStore
    );
    try {
      await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
      composition.paneLayout.open('acp-chat', { conversationId: 'keep' });
      const before = composition.paneLayout.snapshot;
      await link(b);
      await vi.waitFor(() => expect(target.manager.conversations.has('chat')).toBe(true));
      expect(composition.paneLayout.snapshot).toEqual(before);
    } finally {
      composition.dispose();
    }
  });

  it.each([true, false])(
    'adds the full conversation to a provisioned task (visible: %s)',
    async (visible) => {
      seed(null);
      const target = await openTask(b, visible);
      expect(target.stats()).toEqual({});
      await link(b);
      const [persisted] = await getConversationsForTask(fixture.db, b.projectId, b.taskId);
      await vi.waitFor(() =>
        expect(target.manager.conversations.get('chat')?.data).toEqual(persisted)
      );
      expect(events).toEqual([{ type: 'created', conversation: persisted }]);
      expect(target.stats()).toEqual({ claude: 1 });
      expect(target.pane.tabOrder).toEqual([]);
      expect(bootstrap).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['acp', b],
    ['pty', c],
  ] as const)('moves a %s membership, closing only its source tab', async (type, to) => {
    seed(a, type);
    seed(to, 'acp', 'other');
    const from = await openTask(a);
    const target = await openTask(to);
    from.pane.open(type === 'acp' ? 'acp-chat' : 'conversation', { conversationId: 'chat' });
    target.pane.open('acp-chat', { conversationId: 'other' });
    const targetTab = target.pane.activeTabId;
    expect(from.pane.tabOrder).toHaveLength(1);
    expect(from.stats()).toEqual({ claude: 1 });
    expect(target.stats()).toEqual({ claude: 1 });

    await link(to);
    await vi.waitFor(() => expect(from.pane.tabOrder).toEqual([]));
    const created = (await getConversationsForTask(fixture.db, to.projectId, to.taskId)).find(
      (row) => row.id === 'chat'
    );
    expect(events).toEqual([
      { type: 'deleted', conversationId: 'chat', ...a },
      { type: 'created', conversation: created },
    ]);
    expect(from.manager.sessions.has('chat')).toBe(false);
    expect(from.stats()).toEqual({});
    expect(target.manager.conversations.get('chat')?.data).toEqual(created);
    expect(target.stats()).toEqual({ claude: 2 });
    expect(target.pane.tabOrder).toEqual([targetTab]);
    expect(target.pane.activeTabId).toBe(targetTab);
    expect(markSeen).not.toHaveBeenCalled();
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it('also closes a source subagent tab open without its parent chat', async () => {
    seed(a);
    const from = await openTask(a);
    from.pane.open('acp-subagent', { conversationId: 'chat', sessionId: 'child' });
    expect(from.pane.tabOrder).toHaveLength(1);
    await link(b);
    await vi.waitFor(() => expect(from.pane.tabOrder).toEqual([]));
  });

  describe.each(['splitRight', 'moveTab'] as const)('after %s', (transfer) => {
    it.each(['acp-chat', 'conversation', 'acp-subagent'] as const)(
      'closes the %s tab in its current pane on a conversation move',
      async (kind) => {
        seed(a, kind === 'conversation' ? 'pty' : 'acp');
        seed(a, 'acp', 'keep');
        const { layout, pane, manager } = await openTask(a);
        layout.open('acp-chat', { conversationId: 'keep' });
        const keep = pane.activeTabId!;
        layout.open(kind, { conversationId: 'chat', sessionId: 'child' });
        const moved = pane.activeTabId!;
        if (transfer === 'splitRight') layout.splitRight();
        else {
          const origin = layout.activePaneId;
          layout.moveTab(moved, origin, layout.insertPane(origin, 'right')!);
        }
        const owner = layout.focusedPane;
        expect(owner).not.toBe(pane);
        expect(owner.tabOrder).toEqual([moved]);
        await link(b);
        await vi.waitFor(() => expect(manager.conversations.has('chat')).toBe(false));
        expect(owner.tabOrder).toEqual([]);
        expect(layout.groups.map((group) => group.pane.tabOrder)).toEqual([[keep]]);
      }
    );
  });

  it('retiring a moved chat does not revoke commands from a manually opened destination tab', async () => {
    vi.spyOn(AcpChatStore.prototype, 'commands', 'get').mockReturnValue([
      { id: 'help', name: 'help', description: 'Help', behavior: 'insert' },
    ]);
    seed(a);
    const from = await openTask(a);
    const target = await openTask(b);
    from.pane.open('acp-chat', { conversationId: 'chat' });
    await link(b);
    await vi.waitFor(() => expect(from.pane.tabOrder).toEqual([]));
    expect(target.pane.tabOrder).toEqual([]);
    target.pane.open('acp-chat', { conversationId: 'chat' });
    expect(advertisedCommandProvider.resolve('help', 'chat')).toEqual({ name: 'help' });
    // Dispose the retired source store now instead of waiting for its five-second timer.
    releaseAcpChatResourceManager(a.taskId);
    expect(advertisedCommandProvider.resolve('help', 'chat')).toEqual({ name: 'help' });
  });

  it.each(['acp-chat', 'acp-subagent'] as const)(
    'does not reopen or bootstrap a moved-out %s from closed-tab history',
    async (kind) => {
      seed(a);
      const { pane, layout } = await openTask(a);
      layout.open(kind, { conversationId: 'chat', sessionId: 'child' });
      await link(b);
      await vi.waitFor(() => expect(pane.tabOrder).toEqual([]));
      layout.setViewActive(true);
      pane.reopenClosedTab();
      await vi.waitFor(() => expect(pane.tabOrder).toEqual([]));
      expect(bootstrap).not.toHaveBeenCalled();
    }
  );

  it('distinguishes a cold restored chat from a non-member after the first list arrives', async () => {
    seed(a);
    const gate = deferred<void>();
    listGate = gate.promise;
    const { layout, manager } = provisionTask(a);
    try {
      layout.restoreSnapshot({
        activeGroupId: 'pane',
        groups: [
          {
            groupId: 'pane',
            tabManager: {
              tabs: ['chat', 'gone'].map((id) => ({
                kind: 'acp-chat',
                tabId: id,
                isPreview: false,
                conversationId: id,
              })),
              activeTabId: 'chat',
            },
          },
        ],
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(manager.list.data).toBeNull();
      expect(layout.focusedPane.tabOrder).toEqual(['chat', 'gone']);
    } finally {
      gate.resolve();
      listGate = undefined;
      await manager.list.load();
    }
    await vi.waitFor(() => expect(layout.focusedPane.tabOrder).toEqual(['chat']));
  });

  it.each(['success', 'failure'] as const)(
    'closes chat and subagent optimistically without marking seen on delete %s',
    async (outcome) => {
      seed(a);
      const { layout, manager, pane } = await openTask(a);
      layout.open('acp-subagent', { conversationId: 'chat', sessionId: 'child' });
      layout.open('acp-chat', { conversationId: 'chat' });
      expect(pane.tabOrder).toHaveLength(2);
      if (outcome === 'failure') deleteHostRecord.mockResolvedValueOnce(err({ type: 'rejected' }));
      const deletion = manager.deleteConversation('chat');
      expect(manager.conversations.has('chat')).toBe(false);
      expect(pane.tabOrder).toEqual([]);
      expect(deleteHostRecord).not.toHaveBeenCalled();
      if (outcome === 'success') {
        await deletion;
        expect(createConversationRegistry(fixture.db).getLive('chat')).toBeUndefined();
        pane.reopenClosedTab();
        expect(pane.activeEntry).toBeUndefined();
        await vi.waitFor(() => expect(pane.tabOrder).toEqual([]));
      } else {
        await expect(deletion).rejects.toThrow();
        expect(manager.conversations.has('chat')).toBe(true);
        expect(pane.tabOrder).toEqual([]);
        layout.open('acp-chat', { conversationId: 'chat' });
        expect(pane.tabOrder).toHaveLength(1);
      }
      expect(deleteHostRecord).toHaveBeenCalledOnce();
      // The chat's tmux session, if it has one the host's runtime does not know, ends by identity.
      expect(killTmuxSessions).toHaveBeenCalledExactlyOnceWith({
        sessionIdentities: ['p:a:chat'],
      });
      expect(markSeen).not.toHaveBeenCalled();
    }
  );

  it.each([b, { ...a, projectId: 'q' }])(
    'ignores a delete request for a chat that is not in $projectId/$taskId',
    async (other) => {
      seed(a);
      await wire.client.deleteConversation({ ...other, conversationId: 'chat' });
      expect(deleteHostRecord).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect(createConversationRegistry(fixture.db).getLive('chat')).toMatchObject(a);
    }
  );

  it('does not even write on a same-owner retry', async () => {
    seed(a);
    const from = await openTask(a);
    const original = from.manager.conversations.get('chat');
    fixture.sqlite.exec(
      `CREATE TRIGGER reject_update BEFORE UPDATE ON conversations BEGIN SELECT RAISE(ABORT, 'unexpected write'); END`
    );
    await link(a);
    expect(events).toEqual([]);
    expect(from.manager.conversations.get('chat')).toBe(original);
  });

  it('does not publish a rejected or unwritten link', async () => {
    seed(a);
    const from = await openTask(a);
    const target = await openTask(b);
    await expect(link({ ...b, projectId: 'q' })).rejects.toThrow();
    fixture.sqlite.exec(
      `CREATE TRIGGER skip_update BEFORE UPDATE ON conversations BEGIN SELECT RAISE(IGNORE); END`
    );
    await expect(link(b)).rejects.toThrow();
    expect(events).toEqual([]);
    expect(from.stats()).toEqual({ claude: 1 });
    expect(target.stats()).toEqual({});
    expect(createConversationRegistry(fixture.db).getLive('chat')).toMatchObject(a);
  });

  it('does not dispatch lifecycle hooks to search indexing or the ACP status bridge', async () => {
    seed(a);
    const lifecycle = vi.spyOn(conversationEvents, '_emit');
    await link(b);
    expect(lifecycle).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['deleted', 'created']);
  });
});
