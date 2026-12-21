import { createScope, type Scope } from '@emdash/shared/concurrency';
import { deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import type { AcpConnectionEntry, AcpConnectionSource } from '#runtimes/acp/node/connection/source';
import type { ConversationHandle } from './conversation-handle';
import type { SessionRecord } from './conversation-types';
import { SessionMaterializer, type SessionMaterializerCallbacks } from './session-materializer';

describe('SessionMaterializer', () => {
  it('preserves the existing session after a failed load and cleans up its provisional route', async () => {
    const h = makeAcpHarness();
    h.agent.loadSession.mockRejectedValueOnce(new Error('session file is gone'));
    const setup = materializerHarness(h, { effort: 'high', collaborationMode: 'plan' });
    const result = await setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    expect(result).toMatchObject({ success: false, error: { type: 'invalid_state' } });
    expect(h.agent.newSession).not.toHaveBeenCalled();
    expect(setup.entry.descriptor.sessionId).toBe('retained-session');
    expect(setup.entry.descriptor.options).toEqual({ effort: 'high', collaborationMode: 'plan' });
    expect(setup.discarded).toHaveLength(1);
    expect(setup.loading).toEqual([]);
    await setup.scope.dispose();
    expect(setup.release).toHaveBeenCalledOnce();
  });

  it("reads the session's MCP servers under the session env", async () => {
    const h = makeAcpHarness();
    h.agent.loadSession.mockResolvedValueOnce({});
    const readMcpServers = vi.spyOn(h.deps.agentHost, 'readMcpServers');
    const env = { CLAUDE_CONFIG_DIR: '/tmp/claude-alt' };
    const setup = materializerHarness(h, {}, { env });

    const result = await setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );

    expect(result.success).toBe(true);
    expect(readMcpServers).toHaveBeenCalledWith(setup.entry.descriptor.providerId, env);
    await setup.scope.dispose();
  });

  it.each([
    {
      agentLoadsConfig: false,
      sent: [{ name: 'docs', command: 'docs-mcp', args: ['--stdio'], env: [] }],
    },
    { agentLoadsConfig: true, sent: [] },
  ])(
    'sends MCP servers to new and loaded sessions unless the agent loads its config (agentLoadsConfig: $agentLoadsConfig)',
    async ({ agentLoadsConfig, sent }) => {
      const docs = { name: 'docs', command: 'docs-mcp', args: ['--stdio'] };
      const h = makeAcpHarness({ mcp: { agentLoadsConfig, servers: [docs] } });
      const loaded = materializerHarness(h);
      const created = materializerHarness(h, {}, { sessionId: null });
      try {
        for (const setup of [loaded, created]) {
          const result = await setup.materializer.materialize(
            setup.entry,
            setup.entry.descriptor,
            1,
            setup.scope,
            setup.controller.signal
          );
          expect(result.success).toBe(true);
        }
        expect(h.agent.loadSession).toHaveBeenCalledWith(
          expect.objectContaining({ mcpServers: sent })
        );
        expect(h.agent.newSession).toHaveBeenCalledWith(
          expect.objectContaining({ mcpServers: sent })
        );
        // The MCP settings still read the agent's own file either way.
        expect(await h.deps.agentHost.readMcpServers('claude')).toEqual({
          success: true,
          data: [docs],
        });
      } finally {
        await loaded.scope.dispose();
        await created.scope.dispose();
      }
    }
  );

  it("keeps the agent's explanation of a failed load, such as an invalid settings file", async () => {
    const h = makeAcpHarness();
    const secret = `ghp_${'a'.repeat(36)}`;
    const explanation =
      'Internal error: Claude Code skipped the invalid settings file /home/u/.claude/settings.json ' +
      '(Invalid or malformed JSON), so its permission rules, sandbox settings and hooks would not ' +
      'apply. Fix the file and start the session again.';
    h.agent.loadSession
      .mockRejectedValueOnce(
        Object.assign(new Error(explanation), {
          code: -32603,
          data: { settingsErrors: [{ file: '/home/u/.claude/settings.json' }] },
        })
      )
      .mockRejectedValueOnce(new Error(`failed with ${secret}`));
    const setup = materializerHarness(h);
    const materialize = () =>
      setup.materializer.materialize(
        setup.entry,
        setup.entry.descriptor,
        1,
        setup.scope,
        setup.controller.signal
      );
    try {
      expect(await materialize()).toEqual({
        success: false,
        error: {
          type: 'invalid_state',
          message: `Could not restore this conversation. Its saved session has been preserved. ${explanation} Retry loading it.`,
        },
      });
      const redacted = await materialize();
      expect(JSON.stringify(redacted)).toContain('failed with');
      expect(JSON.stringify(redacted)).not.toContain(secret);
      expect(h.agent.newSession).not.toHaveBeenCalled();
      expect(setup.entry.descriptor.sessionId).toBe('retained-session');
    } finally {
      await setup.scope.dispose();
    }
  });

  it('fails a new session that the agent gave a subagent session id', async () => {
    const h = makeAcpHarness();
    const setup = materializerHarness(h, {}, { sessionId: undefined });
    setup.refusedSessionIds.add('session-1');

    const result = await setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );

    expect(result).toMatchObject({ success: false, error: { type: 'invalid_state' } });
    expect(setup.discarded).toHaveLength(1);
    await setup.scope.dispose();
  });

  it('logs the sanitized provider explanation carried in JSON-RPC error data', async () => {
    const h = makeAcpHarness();
    const warn = vi.fn();
    h.deps.logger = { ...h.deps.logger, warn };
    const secret = `ghp_${'a'.repeat(36)}`;
    h.agent.loadSession.mockRejectedValueOnce(
      Object.assign(new Error('Internal error'), {
        code: -32600,
        data: `no rollout found; token: ${secret}`,
      })
    );
    const setup = materializerHarness(h);
    try {
      await setup.materializer.materialize(
        setup.entry,
        setup.entry.descriptor,
        1,
        setup.scope,
        setup.controller.signal
      );
      expect(warn).toHaveBeenCalledWith(
        'SessionMaterializer: failed to restore existing session',
        expect.objectContaining({
          sessionId: 'retained-session',
          operation: 'loadSession',
          code: -32600,
          providerMessage: expect.stringContaining('no rollout found'),
        })
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    } finally {
      await setup.scope.dispose();
    }
  });

  it('loads an existing session without creating a replacement', async () => {
    const h = makeAcpHarness();
    h.agent.loadSession.mockResolvedValueOnce({});
    const setup = materializerHarness(h);

    const result = await setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.record.cell.acpSessionId).toBe('retained-session');
    expect(result.data.record.resumeOutcome).toBe('loaded');
    expect(h.agent.newSession).not.toHaveBeenCalled();
    expect(setup.loading).toEqual([]);
    expect(setup.routes).toContainEqual({
      processOwner: 'claude:/tmp/workspace:1',
      sessionId: 'retained-session',
      conversationId: 'conv-materializer',
    });

    await setup.scope.dispose();
  });

  it('rejects a late completion after the caller aborts and invalidates the conversation', async () => {
    const h = makeAcpHarness();
    h.agent.newSession = vi.fn(() => new Promise<never>(() => {}));
    const setup = materializerHarness(h, {}, { sessionId: null });

    const pending = setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    await vi.waitFor(() => expect(h.agent.newSession).toHaveBeenCalledTimes(1));
    setup.current.value = false;
    setup.controller.abort(new Error('conversation killed'));

    await expect(pending).resolves.toMatchObject({
      success: false,
      error: { type: 'conversation_not_found' },
    });
    await setup.scope.dispose();
  });

  it('serializes provider load handshakes on one process generation', async () => {
    const h = makeAcpHarness();
    const firstLoad = deferred<Record<string, never>>();
    const secondLoad = deferred<Record<string, never>>();
    h.agent.loadSession
      .mockImplementationOnce(async () => firstLoad.promise)
      .mockImplementationOnce(async () => secondLoad.promise);
    const setup = materializerHarness(h);
    const secondInput = makeStartInput({
      conversationId: 'conv-materializer-2',
      sessionId: 'retained-session-2',
    });
    const secondEntry = {
      conversationId: secondInput.conversationId,
      descriptor: secondInput,
    } as ConversationHandle;

    const first = setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledTimes(1));
    const second = setup.materializer.materialize(
      secondEntry,
      secondEntry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    await Promise.resolve();

    expect(h.agent.loadSession).toHaveBeenCalledTimes(1);
    expect(setup.loading).toEqual(['conv-materializer']);
    firstLoad.resolve({});
    await first;
    await vi.waitFor(() => expect(h.agent.loadSession).toHaveBeenCalledTimes(2));
    expect(setup.loading).toEqual(['conv-materializer-2']);
    secondLoad.resolve({});
    await second;
    await setup.scope.dispose();
  });

  it('does not serialize new-session requests that need no provisional routing', async () => {
    const h = makeAcpHarness();
    const firstNew = deferred<{ sessionId: string }>();
    const secondNew = deferred<{ sessionId: string }>();
    h.agent.newSession
      .mockImplementationOnce(async () => firstNew.promise)
      .mockImplementationOnce(async () => secondNew.promise);
    const setup = materializerHarness(h, {}, { sessionId: null });
    const secondInput = makeStartInput({
      conversationId: 'conv-materializer-2',
      sessionId: null,
    });
    const secondEntry = {
      conversationId: secondInput.conversationId,
      descriptor: secondInput,
    } as ConversationHandle;

    const first = setup.materializer.materialize(
      setup.entry,
      setup.entry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );
    const second = setup.materializer.materialize(
      secondEntry,
      secondEntry.descriptor,
      1,
      setup.scope,
      setup.controller.signal
    );

    await vi.waitFor(() => expect(h.agent.newSession).toHaveBeenCalledTimes(2));
    firstNew.resolve({ sessionId: 'new-session-1' });
    secondNew.resolve({ sessionId: 'new-session-2' });
    await Promise.all([first, second]);
    await setup.scope.dispose();
  });
});

function materializerHarness(
  harness: ReturnType<typeof makeAcpHarness>,
  options: Record<string, string | boolean> = {},
  inputOverrides: Parameters<typeof makeStartInput>[0] = {}
) {
  const input = makeStartInput({
    conversationId: 'conv-materializer',
    sessionId: 'retained-session',
    options,
    ...inputOverrides,
  });
  const entry = {
    conversationId: input.conversationId,
    descriptor: input,
  } as ConversationHandle;
  const connection: AcpConnectionEntry = {
    key: 'claude:/tmp/workspace',
    generation: 1,
    providerId: 'claude',
    cwd: '/tmp/workspace',
    env: input.env ?? {},
    normalize: (update) => update as never,
    agent: harness.agent,
    supportsLoadSession: true,
    mcpCapabilities: { http: false, sse: false },
  };
  const release = vi.fn(async () => {});
  const connections: AcpConnectionSource = {
    acquire: vi.fn(() => ({ ready: async () => connection, release })),
    peek: () => connection,
    invalidate: async () => {},
    dispose: async () => {},
  };
  const scope = createScope({ label: 'session-materializer-test' });
  const controller = new AbortController();
  const current = { value: true };
  const discarded: SessionRecord[] = [];
  const loading: string[] = [];
  const refusedSessionIds = new Set<string>();
  const routes: Array<{
    processOwner: string;
    sessionId: string;
    conversationId: string;
  }> = [];
  const callbacks: SessionMaterializerCallbacks = {
    isCurrent: () => current.value,
    onRecordCreated: (record, recordScope) => ownRecord(record, recordScope),
    onRecordChanged: () => {},
    onSubagentChanged: () => {},
    onRecordClosed: () => {},
    discardRecord: async (record) => {
      discarded.push(record);
      record.cell.dispose();
    },
    registerRoute: (processOwner, sessionId, conversationId) => {
      routes.push({ processOwner, sessionId, conversationId });
      return !refusedSessionIds.has(sessionId);
    },
    beginLoad: (processOwner, sessionId, conversationId) => {
      routes.push({ processOwner, sessionId, conversationId });
      loading.push(conversationId);
      return () => {
        const index = loading.indexOf(conversationId);
        if (index >= 0) loading.splice(index, 1);
      };
    },
    beginNew: (processOwner) => ({
      claim: (sessionId, conversationId) => {
        routes.push({ processOwner, sessionId, conversationId });
        return !refusedSessionIds.has(sessionId);
      },
      end: () => {},
    }),
  };
  const materializer = new SessionMaterializer(
    {
      agentHost: harness.deps.agentHost,
      resolveAttachment: harness.deps.resolveAttachment,
      logger: harness.deps.logger,
    },
    connections,
    callbacks
  );

  return {
    materializer,
    entry,
    scope,
    controller,
    current,
    discarded,
    loading,
    routes,
    refusedSessionIds,
    release,
  };
}

function ownRecord(record: SessionRecord, scope: Scope): void {
  scope.add(() => {
    record.machineStateBinding.dispose();
    record.cell.dispose();
  });
}
