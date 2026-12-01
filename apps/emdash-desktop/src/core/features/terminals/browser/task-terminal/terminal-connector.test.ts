import { deferred } from '@emdash/shared/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTuiAgentsConnector } from '@core/features/conversations/api/browser/conversation-manager';
import type { FrontendPtyConnector } from '@core/features/terminals/api/browser/pty/pty';
import { PtySession } from '@core/features/terminals/api/browser/pty/pty-session';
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

// sendInput is void; the settled RPC promises are the deterministic settle point
// (the connector's tracker continuation registered on them first).
async function settleSends(
  mock: { mock: { results: Array<{ value: unknown }> } },
  count = mock.mock.results.length
): Promise<void> {
  await Promise.allSettled(
    mock.mock.results.slice(0, count).map((r) => r.value as Promise<unknown>)
  );
}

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

    vi.useFakeTimers();
    try {
      const firstError = new Error('transport closed');
      tuiSendInput
        .mockRejectedValueOnce(firstError)
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ success: false, error: { type: 'unavailable' } })
        .mockResolvedValueOnce({ success: true, data: undefined });

      void connector.sendInput?.('a');
      await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledTimes(1));
      await settleSends(tuiSendInput);
      void connector.sendInput?.('bc');
      void connector.sendInput?.('def');
      await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledTimes(3));
      await settleSends(tuiSendInput);
      // Still in the outage burst: no per-keystroke warnings yet.
      expect(log.warn).not.toHaveBeenCalled();

      // Input succeeds again: one summary warning after the quiet period.
      void connector.sendInput?.('g');
      await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledTimes(4));
      await settleSends(tuiSendInput);
      await vi.advanceTimersByTimeAsync(500);
      expect(log.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600);
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(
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
      const late = deferred<never>();
      tuiSendInput
        .mockRejectedValueOnce(new Error('disconnected'))
        .mockReturnValueOnce(late.promise);
      void connector.sendInput?.('x');
      void connector.sendInput?.('y');
      await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledTimes(6));
      await Promise.allSettled([tuiSendInput.mock.results.at(-2)?.value as Promise<unknown>]);
      expect(log.warn).not.toHaveBeenCalled();

      cleanup();
      late.reject(new Error('timed out after disposal'));
      await settleSends(tuiSendInput);
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(
        'ConversationManagerStore: TUI input calls failed or could not be confirmed',
        expect.objectContaining({
          conversationId: 'conv-1',
          failedCalls: 2,
          failedChars: 2,
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts input lost at the connector generation check together with read-only paste', async () => {
    let generation: number | undefined = 1;
    const connector = createTuiAgentsConnector('conv-1', () => generation);
    const session = new PtySession('session-1', undefined, undefined, undefined, connector);
    await session.connect();
    const pane = capturedConnectors[0]!;

    void pane.sendInput?.('a');
    generation = undefined;
    pane.dropped?.('paste📋');
    expect(tuiSendInput).not.toHaveBeenCalled();

    generation = 2;
    void pane.sendInput?.('b');
    await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledOnce());
    session.dispose();
    // The generation-lost send reports back asynchronously, so its drop can
    // land in the paste's episode or the next one; the totals are what count.
    await vi.waitFor(() => {
      const dropped = vi
        .mocked(log.warn)
        .mock.calls.filter(
          ([message]) => message === 'PtySession: dropped input while the session was unavailable'
        )
        .map(([, fields]) => fields as { droppedChunks: number; droppedChars: number });
      expect(dropped.reduce((sum, f) => sum + f.droppedChunks, 0)).toBe(2);
      expect(dropped.reduce((sum, f) => sum + f.droppedChars, 0)).toBe(8);
    });
  });

  it('keeps overlapping failures together when an older input succeeds out of order', async () => {
    vi.useFakeTimers();
    try {
      const connector = createTuiAgentsConnector('conv-1', () => 1);
      const older = deferred<{ success: true; data: undefined }>();
      const later = deferred<never>();
      tuiSendInput
        .mockReturnValueOnce(older.promise)
        .mockRejectedValueOnce(new Error('disconnected'))
        .mockReturnValueOnce(later.promise);
      void connector.sendInput?.('older');
      void connector.sendInput?.('first failure');
      void connector.sendInput?.('later failure');
      await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledTimes(3));
      await Promise.allSettled([tuiSendInput.mock.results[1]?.value as Promise<unknown>]);

      older.resolve({ success: true, data: undefined });
      await older.promise;
      later.reject(new Error('timed out'));
      await settleSends(tuiSendInput);
      expect(log.warn).not.toHaveBeenCalled();

      void connector.sendInput?.('recovered');
      await settleSends(tuiSendInput);
      await vi.advanceTimersByTimeAsync(999);
      expect(log.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(
        'ConversationManagerStore: TUI input calls failed or could not be confirmed',
        expect.objectContaining({
          conversationId: 'conv-1',
          failedCalls: 2,
          failedChars: 26,
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an outage when the host is ready again without waiting for another key', async () => {
    const connector = createTuiAgentsConnector('conv-1', () => 1);
    const session = new PtySession('session-1', undefined, undefined, undefined, connector);
    await session.connect();
    const pane = capturedConnectors[0]!;
    tuiSendInput.mockRejectedValueOnce(new Error('disconnected'));
    void pane.sendInput?.('a');
    pane.dropped?.('paste');
    await vi.waitFor(() => expect(tuiSendInput).toHaveBeenCalledOnce());
    expect(log.warn).not.toHaveBeenCalled();

    session.resumeIfRequested();
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledTimes(2));
    expect(log.warn).toHaveBeenCalledWith(
      'PtySession: dropped input while the session was unavailable',
      expect.objectContaining({ droppedChunks: 1, droppedChars: 5 })
    );
    expect(log.warn).toHaveBeenCalledWith(
      'ConversationManagerStore: TUI input calls failed or could not be confirmed',
      expect.objectContaining({ failedCalls: 1, failedChars: 1 })
    );
    session.dispose();
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('coalesces alternating failures and successes until input stays healthy', async () => {
    vi.useFakeTimers();
    try {
      const connector = createTuiAgentsConnector('conv-1', () => 1);
      const error = new Error('disconnected');
      for (let index = 0; index < 3; index += 1) {
        tuiSendInput.mockRejectedValueOnce(error);
        void connector.sendInput?.('a');
        await settleSends(tuiSendInput);
        void connector.sendInput?.('b');
        await settleSends(tuiSendInput);
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(log.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(899);
      expect(log.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(
        'ConversationManagerStore: TUI input calls failed or could not be confirmed',
        expect.objectContaining({ failedCalls: 3, failedChars: 3 })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('summarizes a 430-write failure burst independently for panes with matching IDs', async () => {
    const { store, connector: terminal } = await getConnector();
    const tui = createTuiAgentsConnector('term-1', () => 1);
    const error = new Error('disconnected');
    tuiSendInput.mockRejectedValue(error);
    terminalSendInput.mockRejectedValue(error);

    await Promise.all(Array.from({ length: 430 }, () => Promise.resolve(tui.sendInput?.('a'))));
    void terminal.sendInput?.('📋');
    await vi.waitFor(() => expect(terminalSendInput).toHaveBeenCalledOnce());
    expect(log.warn).not.toHaveBeenCalled();

    tui.flushInput?.();
    store.sessions.get('term-1')!.resumeIfRequested();
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledTimes(2));
    expect(log.warn).toHaveBeenCalledWith(
      'ConversationManagerStore: TUI input calls failed or could not be confirmed',
      expect.objectContaining({ conversationId: 'term-1', failedCalls: 430, failedChars: 430 })
    );
    expect(log.warn).toHaveBeenCalledWith(
      'TerminalManagerStore: terminal input calls failed or could not be confirmed',
      expect.objectContaining({ terminalId: 'term-1', failedCalls: 1, failedChars: 2 })
    );
    store.dispose();
  });

  it('rate-limits failed terminal input warnings to one summary line per outage per pane', async () => {
    const { store, connector } = await getConnector();
    const fakeTerminal = { reset: vi.fn(), write: vi.fn() } as never;
    const connectPromise = connector.connect(fakeTerminal);
    await vi.waitFor(() => expect(createdBindings).toHaveLength(1));
    createdBindings[0]!.resolveReady();
    const cleanup = await connectPromise;

    vi.useFakeTimers();
    try {
      const firstError = new Error('transport closed');
      terminalSendInput
        .mockRejectedValueOnce(firstError)
        .mockResolvedValueOnce({ success: false, error: { type: 'unavailable' } })
        .mockResolvedValueOnce({ success: true, data: undefined });

      void connector.sendInput?.('ls');
      await vi.waitFor(() => expect(terminalSendInput).toHaveBeenCalledTimes(1));
      await settleSends(terminalSendInput);
      void connector.sendInput?.('\r');
      await vi.waitFor(() => expect(terminalSendInput).toHaveBeenCalledTimes(2));
      await settleSends(terminalSendInput);
      expect(log.warn).not.toHaveBeenCalled();

      void connector.sendInput?.('pwd\r');
      await vi.waitFor(() => expect(terminalSendInput).toHaveBeenCalledTimes(3));
      await settleSends(terminalSendInput);
      await vi.advanceTimersByTimeAsync(500);
      expect(log.warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600);
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(
        'TerminalManagerStore: terminal input calls failed or could not be confirmed',
        expect.objectContaining({
          terminalId: 'term-1',
          failedCalls: 2,
          failedChars: 3,
          error: firstError,
        })
      );
    } finally {
      vi.useRealTimers();
    }

    cleanup();
    store.dispose();
  });
});
