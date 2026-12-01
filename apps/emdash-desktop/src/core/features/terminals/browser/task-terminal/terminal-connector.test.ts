import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTuiAgentsConnector } from '@core/features/conversations/api/browser/conversation-manager';
import type { FrontendPtyConnector } from '@core/features/terminals/api/browser/pty/pty';
import { TerminalManagerStore } from '@core/features/terminals/api/browser/task-terminal/terminal-manager';
import { createScriptsConnector } from '@core/features/workspaces/api/browser/lifecycle-scripts';
import { log } from '@core/primitives/logging/browser/logger';

const terminalSendInput = vi.hoisted(() =>
  vi.fn<
    (args: {
      workspaceId: string;
      terminalId: string;
      data: string;
    }) => Promise<{ success: true; data: undefined } | { success: false; error: unknown }>
  >(async () => ({ success: true, data: undefined }))
);
const tuiSendInput = vi.hoisted(() =>
  vi.fn<
    (args: {
      conversationId: string;
      data: string;
    }) => Promise<{ success: true; data: undefined } | { success: false; error: unknown }>
  >(async () => ({ success: true, data: undefined }))
);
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

vi.mock('@core/primitives/logging/browser/logger', () => ({
  log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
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
    sendInput: terminalSendInput,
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
      sendInput: tuiSendInput,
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
    vi.mocked(log.warn).mockClear();
    terminalSendInput.mockReset().mockResolvedValue({ success: true, data: undefined });
    tuiSendInput.mockReset().mockResolvedValue({ success: true, data: undefined });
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

  it('rate-limits failed TUI input warnings to one summary line per outage per pane', async () => {
    const connector = createTuiAgentsConnector('conv-1', () => 1);
    const fakeTerminal = { reset: vi.fn(), write: vi.fn() } as never;
    const connectPromise = connector.connect(fakeTerminal);
    await vi.waitFor(() => expect(createdBindings).toHaveLength(1));
    createdBindings[0]!.resolveReady();
    const cleanup = await connectPromise;

    const firstError = new Error('transport closed');
    tuiSendInput
      .mockRejectedValueOnce(firstError)
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ success: false, error: { type: 'unavailable' } })
      .mockResolvedValueOnce({ success: true, data: undefined });

    connector.sendInput?.('a');
    await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    connector.sendInput?.('bc');
    connector.sendInput?.('def');

    await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledTimes(3));
    // Still in the outage burst: no per-keystroke warnings yet.
    expect(log.warn).not.toHaveBeenCalled();

    // Input succeeds again: one summary warning for the whole burst.
    connector.sendInput?.('g');
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledOnce());
    expect(log.warn).toHaveBeenCalledWith(
      'ConversationManagerStore: TUI input calls failed or could not be confirmed',
      expect.objectContaining({
        conversationId: 'conv-1',
        failedCalls: 3,
        failedChars: 6,
        error: firstError,
      })
    );

    // Another failure burst flushed when the binding cleans up (reconnect/dispose).
    vi.mocked(log.warn).mockClear();
    tuiSendInput.mockRejectedValue(new Error('disconnected'));
    connector.sendInput?.('x');
    connector.sendInput?.('y');
    await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledTimes(6));
    expect(log.warn).not.toHaveBeenCalled();

    cleanup();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      'ConversationManagerStore: TUI input calls failed or could not be confirmed',
      expect.objectContaining({
        conversationId: 'conv-1',
        failedCalls: 2,
        failedChars: 2,
      })
    );
  });

  it('rate-limits failed terminal input warnings to one summary line per outage per pane', async () => {
    const { store, connector } = await getConnector();
    const fakeTerminal = { reset: vi.fn(), write: vi.fn() } as never;
    const connectPromise = connector.connect(fakeTerminal);
    await vi.waitFor(() => expect(createdBindings).toHaveLength(1));
    createdBindings[0]!.resolveReady();
    const cleanup = await connectPromise;

    const firstError = new Error('transport closed');
    terminalSendInput
      .mockRejectedValueOnce(firstError)
      .mockResolvedValueOnce({ success: false, error: { type: 'unavailable' } })
      .mockResolvedValueOnce({ success: true, data: undefined });

    connector.sendInput?.('ls');
    await vi.waitFor(() => expect(terminalSendInput).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    connector.sendInput?.('\r');

    await vi.waitFor(() => expect(terminalSendInput).toHaveBeenCalledTimes(2));
    expect(log.warn).not.toHaveBeenCalled();

    connector.sendInput?.('pwd\r');
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledOnce());
    expect(log.warn).toHaveBeenCalledWith(
      'TerminalManagerStore: terminal input calls failed or could not be confirmed',
      expect.objectContaining({
        terminalId: 'term-1',
        failedCalls: 2,
        failedChars: 3,
        error: firstError,
      })
    );

    cleanup();
    store.dispose();
  });
});
