import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTuiAgentsConnector } from '@core/features/conversations/api/browser/conversation-manager';
import type { FrontendPtyConnector } from '@core/features/terminals/api/browser/pty/pty';
import { TerminalManagerStore } from '@core/features/terminals/api/browser/task-terminal/terminal-manager';
import { createScriptsConnector } from '@core/features/workspaces/api/browser/lifecycle-scripts';

const createdBindings = vi.hoisted(
  () =>
    [] as Array<{
      ready: Promise<void>;
      resolveReady: () => void;
      rejectReady: (err: Error) => void;
      dispose: ReturnType<typeof vi.fn>;
    }>
);
const capturedConnectors = vi.hoisted(() => [] as FrontendPtyConnector[]);

vi.mock('@emdash/wire/live', () => ({
  ReplicaLog: class {
    readonly ready: Promise<void>;
    readonly dispose = vi.fn();
    constructor() {
      let resolveReady!: () => void;
      let rejectReady!: (err: Error) => void;
      this.ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      createdBindings.push({
        ready: this.ready,
        resolveReady,
        rejectReady,
        dispose: this.dispose,
      });
    }
  },
}));

vi.mock('@core/features/editor/api/browser/open-file-in-file-editor', () => ({
  makeFileLinkHandlers: () => ({}),
}));

vi.mock('@core/features/settings/api/browser/app-settings-client', () => ({
  getAppSettingValueSnapshot: () => undefined,
}));

vi.mock('@core/features/terminals/api/browser/client', () => ({
  getTerminalsClient: async () => ({
    list: async () => ({
      success: true,
      data: [
        {
          id: 'term-1',
          projectId: 'proj-1',
          taskId: 'task-1',
          name: 'Terminal 1',
          shellId: 'system',
        },
      ],
    }),
    hydrate: async () => ({
      success: true,
      data: { key: { workspaceId: 'ws-1', terminalId: 'term-1' } },
    }),
    output: { handle: () => ({}) },
    sendInput: async () => ({ success: true, data: undefined }),
    resize: async () => ({ success: true, data: undefined }),
  }),
}));

vi.mock('@core/features/workspaces/api/browser/client', () => ({
  getLifecycleScriptsClient: async () => ({
    output: { handle: () => ({}) },
    sendInput: async () => ({ success: true, data: undefined }),
    resize: async () => ({ success: true, data: undefined }),
  }),
}));

vi.mock('@core/features/conversations/api/browser/client', () => ({
  getConversationsClient: async () => ({
    tui: {
      output: { handle: () => ({}) },
      sendInput: async () => ({ success: true, data: undefined }),
      resize: async () => ({ success: true, data: undefined }),
    },
  }),
}));

vi.mock('@core/features/terminals/api/browser/pty/pty', () => ({
  FrontendPty: class {
    constructor(
      readonly sessionId: string,
      _theme?: unknown,
      _file?: unknown,
      _external?: unknown,
      readonly connector?: FrontendPtyConnector
    ) {
      if (connector) capturedConnectors.push(connector);
    }
    connect = vi.fn(async () => {});
    dispose = vi.fn();
  },
}));

describe('createTerminalsConnector ReplicaLog binding ownership', () => {
  beforeEach(() => {
    createdBindings.length = 0;
    capturedConnectors.length = 0;
  });

  async function getConnector(): Promise<{
    store: TerminalManagerStore;
    connector: FrontendPtyConnector;
  }> {
    const store = new TerminalManagerStore('proj-1', 'task-1');
    await vi.waitFor(() => {
      expect(store.sessions.has('term-1')).toBe(true);
    });
    const session = store.sessions.get('term-1')!;
    await session.connect();
    expect(capturedConnectors).toHaveLength(1);
    return { store, connector: capturedConnectors[0]! };
  }

  it('disposes only its own ReplicaLog binding when two connect() calls overlap', async () => {
    const { store, connector } = await getConnector();
    const fakeTerminal = { reset: vi.fn(), write: vi.fn() } as never;

    const firstPromise = connector.connect(fakeTerminal);
    await vi.waitFor(() => expect(createdBindings).toHaveLength(1));

    const secondPromise = connector.connect(fakeTerminal);
    await vi.waitFor(() => expect(createdBindings).toHaveLength(2));

    const [firstBinding, secondBinding] = createdBindings;
    firstBinding!.resolveReady();
    secondBinding!.resolveReady();

    const cleanupFirst = await firstPromise;
    const cleanupSecond = await secondPromise;

    cleanupFirst();
    expect(firstBinding!.dispose).toHaveBeenCalledOnce();
    expect(secondBinding!.dispose).not.toHaveBeenCalled();

    // Calling cleanupFirst again is a no-op and never touches secondBinding.
    cleanupFirst();
    expect(firstBinding!.dispose).toHaveBeenCalledOnce();
    expect(secondBinding!.dispose).not.toHaveBeenCalled();

    cleanupSecond();
    expect(secondBinding!.dispose).toHaveBeenCalledOnce();

    store.dispose();
  });

  it('disposes the ReplicaLog binding if ready rejects', async () => {
    const { store, connector } = await getConnector();
    const fakeTerminal = { reset: vi.fn(), write: vi.fn() } as never;

    const pending = connector.connect(fakeTerminal);
    await vi.waitFor(() => expect(createdBindings).toHaveLength(1));

    createdBindings[0]!.rejectReady(new Error('snapshot failed'));
    await expect(pending).rejects.toThrow('snapshot failed');
    expect(createdBindings[0]!.dispose).toHaveBeenCalledOnce();

    store.dispose();
  });

  it.each([
    {
      name: 'scripts connector',
      make: () => createScriptsConnector('ws-1', 'setup'),
    },
    {
      name: 'TUI agents connector',
      make: () => createTuiAgentsConnector('conv-1', () => 1),
    },
  ])(
    'isolates overlapping connect() bindings and disposes on ready rejection for $name',
    async ({ make }) => {
      const connector = make();
      const fakeTerminal = { reset: vi.fn(), write: vi.fn() } as never;

      const firstPromise = connector.connect(fakeTerminal);
      await vi.waitFor(() => expect(createdBindings).toHaveLength(1));

      const secondPromise = connector.connect(fakeTerminal);
      await vi.waitFor(() => expect(createdBindings).toHaveLength(2));

      const [firstBinding, secondBinding] = createdBindings;
      firstBinding!.resolveReady();
      secondBinding!.resolveReady();

      const cleanupFirst = await firstPromise;
      const cleanupSecond = await secondPromise;

      cleanupFirst();
      expect(firstBinding!.dispose).toHaveBeenCalledOnce();
      expect(secondBinding!.dispose).not.toHaveBeenCalled();

      cleanupSecond();
      expect(secondBinding!.dispose).toHaveBeenCalledOnce();

      const failing = connector.connect(fakeTerminal);
      await vi.waitFor(() => expect(createdBindings).toHaveLength(3));
      createdBindings[2]!.rejectReady(new Error('snapshot failed'));
      await expect(failing).rejects.toThrow('snapshot failed');
      expect(createdBindings[2]!.dispose).toHaveBeenCalledOnce();
    }
  );
});
