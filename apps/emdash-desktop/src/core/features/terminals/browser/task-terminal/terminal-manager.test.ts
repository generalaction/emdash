import { observable, runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectHostAccess,
  ProjectHostAccessState,
} from '@core/features/projects/api/browser/stores/project-context';
import { REFUSED_BURST_PAUSE_MS } from '@core/features/terminals/api/browser/pty/pty-session';
import { TerminalManagerStore } from '@core/features/terminals/api/browser/task-terminal/terminal-manager';

const createTerminal = vi.hoisted(() => vi.fn());
const listTerminals = vi.hoisted(() => vi.fn());
const hydrateTerminal = vi.hoisted(() => vi.fn());
const renameTerminal = vi.hoisted(() => vi.fn());
const deleteTerminal = vi.hoisted(() => vi.fn());
const frontendConnect = vi.hoisted(() => vi.fn());
const frontendDispose = vi.hoisted(() => vi.fn());
const getAppSettingValueSnapshot = vi.hoisted(() => vi.fn());
const sendTerminalInput = vi.hoisted(() => vi.fn());
const toastWarning = vi.hoisted(() => vi.fn());

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast: { warning: toastWarning },
}));

vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({}),
}));

vi.mock('@core/features/settings/api/browser/app-settings-client', () => ({
  getAppSettingValueSnapshot,
}));

vi.mock('@core/features/terminals/api/browser/client', () => ({
  getTerminalsClient: async () => ({
    create: createTerminal,
    delete: deleteTerminal,
    list: listTerminals,
    hydrate: hydrateTerminal,
    rename: renameTerminal,
    sendInput: sendTerminalInput,
  }),
}));

vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({
  FrontendPty: class {
    constructor(
      readonly sessionId: string,
      _theme?: unknown,
      _file?: unknown,
      _external?: unknown,
      readonly connector?: { sendInput?(data: string): void }
    ) {}

    connect = frontendConnect;
    dispose = frontendDispose;
    sendInput(data: string) {
      this.connector?.sendInput?.(data);
    }
  },
}));

vi.mock('@core/features/conversations/browser/acp/acp-chat-store', () => ({
  AcpChatStore: class {
    conversationId = '';
    dispose() {}
    bootstrap() {}
  },
}));

vi.mock('@core/features/conversations/browser/acp/acp-chat-panel', () => ({
  AcpChatPanel: () => null,
}));

describe('TerminalManagerStore session hydration', () => {
  beforeEach(() => {
    createTerminal.mockReset();
    listTerminals.mockReset();
    hydrateTerminal.mockReset();
    renameTerminal.mockReset();
    deleteTerminal.mockReset();
    frontendConnect.mockReset();
    frontendDispose.mockReset();
    getAppSettingValueSnapshot.mockReset();
    sendTerminalInput.mockReset();
    sendTerminalInput.mockResolvedValue({ success: true, data: undefined });
    toastWarning.mockReset();

    createTerminal.mockImplementation(async (input) => ({
      success: true,
      data: {
        terminal: { ...input, shellId: input.shell ?? 'system' },
        key: { workspaceId: 'workspace-1', terminalId: input.id },
      },
    }));
    listTerminals.mockResolvedValue({ success: true, data: [] });
    hydrateTerminal.mockResolvedValue({
      success: true,
      data: {
        key: { workspaceId: 'workspace-1', terminalId: 'terminal-1' },
      },
    });
    renameTerminal.mockResolvedValue({ success: true, data: undefined });
    deleteTerminal.mockResolvedValue({ success: true, data: undefined });
    frontendConnect.mockResolvedValue(undefined);
    getAppSettingValueSnapshot.mockReturnValue(undefined);
  });

  it('creates terminal sessions from records without hydrating until the session connects', async () => {
    listTerminals.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'terminal-1',
          projectId: 'project-1',
          taskId: 'task-1',
          shellId: 'system',
          name: 'Terminal 1',
        },
      ],
    });
    const store = new TerminalManagerStore('project-1', 'task-1');

    store.list.setValue([
      {
        id: 'terminal-1',
        projectId: 'project-1',
        taskId: 'task-1',
        shellId: 'system',
        name: 'Terminal 1',
      },
    ]);

    expect(hydrateTerminal).not.toHaveBeenCalled();

    const session = store.sessions.get('terminal-1');
    expect(session).toBeDefined();

    await session?.connect();

    expect(hydrateTerminal).toHaveBeenCalledTimes(1);
    expect(hydrateTerminal).toHaveBeenCalledWith({
      projectId: 'project-1',
      taskId: 'task-1',
      terminalId: 'terminal-1',
    });
    expect(frontendConnect).toHaveBeenCalledTimes(1);

    await session?.connect();

    expect(hydrateTerminal).toHaveBeenCalledTimes(1);
    expect(frontendConnect).toHaveBeenCalledTimes(1);

    store.dispose();
  });

  it('attaches a terminal shown before the Host created it once the creation finishes', async () => {
    let finishCreate: () => void = () => {};
    createTerminal.mockImplementation(
      (input) =>
        new Promise((resolve) => {
          finishCreate = () =>
            resolve({
              success: true,
              data: {
                terminal: { ...input, shellId: 'system' },
                key: { workspaceId: 'workspace-1', terminalId: input.id },
              },
            });
        })
    );
    // A list read before the Host recorded the new terminal arrives while it is being created.
    let finishList: (data: unknown[]) => void = () => {};
    listTerminals.mockReturnValue(
      new Promise((resolve) => (finishList = (data) => resolve({ success: true, data })))
    );
    const store = new TerminalManagerStore('project-1', 'task-1');

    const created = store.createDefaultTerminal(undefined, 'terminal-new');
    const session = store.sessions.get('terminal-new');
    expect(session).toBeDefined();
    // The pane shows the new terminal at once and starts connecting its session.
    const connecting = session!.connect();
    await Promise.resolve();
    expect(session!.status).toBe('connecting');
    expect(frontendConnect).not.toHaveBeenCalled();

    finishList([]);
    await vi.waitFor(() => expect(store.isLoaded).toBe(true));
    // Still being created: the list does not evict it.
    expect(store.terminals.has('terminal-new')).toBe(true);
    expect(store.sessions.get('terminal-new')).toBe(session);

    finishCreate();
    await created;
    await connecting;
    expect(session!.status).toBe('ready');
    // The creation spawned it: no separate hydrate races the create.
    expect(hydrateTerminal).not.toHaveBeenCalled();
    expect(frontendConnect).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('closes the session of a terminal whose creation failed, without attaching it', async () => {
    createTerminal.mockResolvedValue({ success: false, error: { type: 'spawn-failed' } });
    listTerminals.mockReturnValue(new Promise(() => {}));
    const store = new TerminalManagerStore('project-1', 'task-1');
    const created = store.createDefaultTerminal(undefined, 'terminal-new');
    const session = store.sessions.get('terminal-new')!;
    const connecting = session.connect();
    await expect(created).rejects.toThrow();
    await connecting.catch(() => {});
    expect(store.terminals.has('terminal-new')).toBe(false);
    expect(session.status).toBe('disconnected');
    expect(frontendConnect).not.toHaveBeenCalled();
    store.dispose();
  });

  it('uses the cached default shell for optimistic terminals when no shell is specified', async () => {
    getAppSettingValueSnapshot.mockReturnValue({ defaultShell: 'fish' });
    createTerminal.mockResolvedValue({
      success: true,
      data: {
        terminal: {
          id: 'terminal-1',
          projectId: 'project-1',
          taskId: 'task-1',
          shellId: 'fish',
          name: 'Terminal 1',
        },
        key: { workspaceId: 'workspace-1', terminalId: 'terminal-1' },
      },
    });
    const store = new TerminalManagerStore('project-1', 'task-1');

    const promise = store.createTerminal({
      id: 'terminal-1',
      projectId: 'project-1',
      taskId: 'task-1',
      name: 'Terminal 1',
    });

    expect(store.terminals.get('terminal-1')?.data.shellId).toBe('fish');
    await promise;
    store.dispose();
  });

  it('keeps observed terminal records stale and blocks live creation while offline', async () => {
    const host = {
      state: {
        kind: 'degraded',
        situation: 'offline',
        recovery: 'automatic',
      },
      liveAction: {
        kind: 'disabled',
        state: {
          kind: 'degraded',
          situation: 'offline',
          recovery: 'automatic',
        },
      },
    } as ProjectHostAccess;
    const store = new TerminalManagerStore('project-1', 'task-1', host);
    store.list.setValue([]);

    expect(store.observation).toEqual({ kind: 'stale', value: [] });
    await expect(
      store.createTerminal({
        id: 'terminal-offline',
        projectId: 'project-1',
        taskId: 'task-1',
        name: 'Terminal 1',
      })
    ).rejects.toThrow('Live actions are unavailable');
    expect(createTerminal).not.toHaveBeenCalled();
    expect(store.terminals.has('terminal-offline')).toBe(false);
    store.dispose();
  });

  it('keeps a requested session disconnected offline and reconnects it after recovery', async () => {
    listTerminals.mockResolvedValue({
      success: true,
      data: [
        {
          id: 'terminal-1',
          projectId: 'project-1',
          taskId: 'task-1',
          shellId: 'system',
          name: 'Terminal 1',
        },
      ],
    });
    const state = observable.box<ProjectHostAccessState>({
      kind: 'degraded',
      situation: 'offline',
      recovery: 'automatic',
    });
    const hostAccess = {
      get state() {
        return state.get();
      },
      get liveAction() {
        const current = state.get();
        return current.kind === 'ready'
          ? ({ kind: 'enabled' } as const)
          : ({ kind: 'disabled', state: current } as const);
      },
    } as ProjectHostAccess;
    const store = new TerminalManagerStore('project-1', 'task-1', hostAccess);
    store.list.setValue([
      {
        id: 'terminal-1',
        projectId: 'project-1',
        taskId: 'task-1',
        shellId: 'system',
        name: 'Terminal 1',
      },
    ]);
    const session = store.sessions.get('terminal-1');

    await session?.connect();

    expect(session?.status).toBe('disconnected');
    expect(hydrateTerminal).not.toHaveBeenCalled();

    runInAction(() => state.set({ kind: 'ready', hostGeneration: 2 }));
    await vi.waitFor(() => expect(session?.status).toBe('ready'));
    expect(hydrateTerminal).toHaveBeenCalledTimes(1);
    expect(frontendConnect).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('keeps a new terminal that a list read before its creation omits, until a list includes it', async () => {
    listTerminals.mockReturnValue(new Promise(() => {}));
    const store = new TerminalManagerStore('project-1', 'task-1');
    await store.createDefaultTerminal(undefined, 'terminal-new');
    const record = {
      id: 'terminal-new',
      projectId: 'project-1',
      taskId: 'task-1',
      shellId: 'system',
      name: 'Terminal 1',
    } as const;

    // A list that read the database before the creation arrives after it finished.
    store.list.setValue([]);
    expect(store.terminals.has('terminal-new')).toBe(true);
    expect(store.sessions.get('terminal-new')).toBeDefined();

    // Once a list has included it, a later list without it removes it as usual.
    store.list.setValue([record]);
    store.list.setValue([]);
    expect(store.terminals.has('terminal-new')).toBe(false);
    store.dispose();
  });

  it('never splices held input across a Host outage that keeps its generation', async () => {
    const record = {
      id: 'terminal-1',
      projectId: 'project-1',
      taskId: 'task-1',
      shellId: 'system',
      name: 'Terminal 1',
    } as const;
    listTerminals.mockResolvedValue({ success: true, data: [record] });
    const state = observable.box<ProjectHostAccessState>({ kind: 'ready', hostGeneration: 1 });
    const hostAccess = {
      get state() {
        return state.get();
      },
      get liveAction() {
        const current = state.get();
        return current.kind === 'ready'
          ? ({ kind: 'enabled' } as const)
          : ({ kind: 'disabled', state: current } as const);
      },
    } as ProjectHostAccess;
    let attach: () => void = () => {};
    frontendConnect.mockImplementation(() => new Promise<void>((resolve) => (attach = resolve)));
    const store = new TerminalManagerStore('project-1', 'task-1', hostAccess);
    store.list.setValue([record]);
    const session = store.sessions.get('terminal-1')!;
    const connecting = session.connect();
    await vi.waitFor(() => expect(frontendConnect).toHaveBeenCalled());
    const type = (data: string) =>
      (session.pty as unknown as { sendInput(data: string): void }).sendInput(data);

    let now = 10_000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      type('rm -rf ');
      // The Host check fails: the pane is hidden, and keys typed now reach no session.
      runInAction(() =>
        state.set({ kind: 'degraded', situation: 'checking', recovery: 'automatic' })
      );
      // It recovers on the same generation, so the attach in flight carries on.
      runInAction(() => state.set({ kind: 'ready', hostGeneration: 1 }));
      now += 50;
      type('*\r');
      attach();
      await connecting;
      expect(session.status).toBe('ready');
      await Promise.resolve();
      expect(sendTerminalInput).not.toHaveBeenCalled();
      expect(toastWarning).toHaveBeenCalledOnce();

      // Tail typed without pausing is refused with no second warning.
      now += 50;
      type('more');
      await Promise.resolve();
      expect(sendTerminalInput).not.toHaveBeenCalled();
      expect(toastWarning).toHaveBeenCalledOnce();

      // After pausing, fresh typing flows to the shell.
      now += REFUSED_BURST_PAUSE_MS;
      type('ls\r');
      await vi.waitFor(() => expect(sendTerminalInput).toHaveBeenCalledOnce());
      expect(sendTerminalInput).toHaveBeenCalledWith(expect.objectContaining({ data: 'ls\r' }));
    } finally {
      nowSpy.mockRestore();
      store.dispose();
    }
  });
});
