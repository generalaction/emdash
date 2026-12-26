import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryFs } from '../../testing/memory-fs';
import { provider } from './index';
import { OPENCODE_PLUGIN_CONTENT } from './plugin-file';

async function loadPlugin() {
  const source = Buffer.from(OPENCODE_PLUGIN_CONTENT).toString('base64');
  return import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
}

function hookTypes(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map(([, init]) => {
    const headers = new Headers((init as RequestInit).headers);
    return headers.get('X-Emdash-Event-Type') ?? '';
  });
}

async function stubHookEnv() {
  vi.stubEnv('EMDASH_HOOK_PORT', '9876');
  vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
  vi.stubEnv('EMDASH_PTY_ID', 'pty-outcomes');
  const fetchMock = vi.fn().mockResolvedValue(new Response());
  vi.stubGlobal('fetch', fetchMock);
  const plugin = await loadPlugin();
  return { fetchMock, plugin };
}

async function createEventHarness() {
  const { fetchMock, plugin } = await stubHookEnv();
  const v1 = await plugin.EmdashNotifications();
  return { fetchMock, send: v1.event };
}

type PluginModule = Awaited<ReturnType<typeof loadPlugin>>;
type OpenCodeHooks = {
  event: (input: { event: unknown }) => Promise<void>;
  dispose: () => Promise<void>;
};

// Mirrors applyPlugin() in OpenCode 1.3.4 through 1.19.x: a default export with an id
// must provide server(), and the named exports are then ignored.
async function loadWithV1Loader(plugin: PluginModule): Promise<OpenCodeHooks[]> {
  const definition = plugin.default;
  if ('id' in definition || 'server' in definition) {
    if (typeof definition.server !== 'function') {
      throw new TypeError('Plugin must default export an object with server()');
    }
    return [await definition.server({ directory: '/repo' }, undefined)];
  }
  const hooks: OpenCodeHooks[] = [];
  for (const entry of new Set(Object.values(plugin))) {
    hooks.push(await (entry as (input: unknown) => Promise<OpenCodeHooks>)({ directory: '/repo' }));
  }
  return hooks;
}

// Mirrors OpenCode up to 1.3.3: every export is called in name order, and hooks
// registered before a failing export stay registered.
async function loadWithLegacyLoader(plugin: PluginModule): Promise<OpenCodeHooks[]> {
  const hooks: OpenCodeHooks[] = [];
  try {
    for (const entry of new Set(Object.values(plugin))) {
      hooks.push(await (entry as (input: unknown) => Promise<OpenCodeHooks>)({}));
    }
  } catch {
    // OpenCode reports the failing export and continues.
  }
  return hooks;
}

function idleEvents(sessionID: string) {
  return [
    { type: 'session.status', properties: { sessionID, status: { type: 'idle' } } },
    { type: 'session.idle', properties: { sessionID } },
  ];
}

describe('OpenCode plugin hooks', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('installs a plugin that supports the OpenCode v1 and v2 entry points', async () => {
    const fs = createMemoryFs();

    const written = await provider.behavior.plugins?.installPlugin(fs, { kind: 'global' });

    expect(written).toEqual(['plugins/emdash-notifications.js']);
    const content = await fs.read('plugins/emdash-notifications.js');
    expect(content).toContain("id: 'emdash-notifications'");
  });

  it.each([
    ['1.3.4 and later', loadWithV1Loader],
    ['1.3.3 and earlier', loadWithLegacyLoader],
  ])('delivers each event once through the OpenCode %s loader', async (_versions, load) => {
    const { fetchMock, plugin } = await stubHookEnv();
    const hooks = await load(plugin);
    const events = [
      { type: 'session.status', properties: { sessionID: 'ses_v1', status: { type: 'busy' } } },
      ...idleEvents('ses_v1'),
    ];

    for (const event of events) {
      for (const hook of hooks) await hook.event({ event });
    }

    expect(hooks).toHaveLength(1);
    expect(hookTypes(fetchMock)).toEqual(['session', 'start', 'session', 'stop', 'session']);
  });

  it('keeps hooks in order when OpenCode does not wait for the event handler', async () => {
    const { fetchMock, plugin } = await stubHookEnv();
    const received: string[] = [];
    let delay = 20;
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      // Each request is faster than the one before it, so parallel requests would overtake.
      await new Promise((resolve) => setTimeout(resolve, (delay -= 5)));
      received.push(new Headers(init.headers).get('X-Emdash-Event-Type') ?? '');
      return new Response();
    });
    const [hook] = await loadWithV1Loader(plugin);

    void hook.event({
      event: {
        type: 'session.status',
        properties: { sessionID: 'ses_order', status: { type: 'busy' } },
      },
    });
    void hook.event({ event: { type: 'session.idle', properties: { sessionID: 'ses_order' } } });

    // OpenCode calls dispose() on shutdown, so queued hooks must be sent before it resolves.
    await hook.dispose();
    expect(received).toEqual(['session', 'start', 'session', 'stop']);
  });

  it('does not hold up shutdown when Emdash does not respond', async () => {
    const { fetchMock, plugin } = await stubHookEnv();
    const [hook] = await loadWithV1Loader(plugin);
    vi.useFakeTimers();
    try {
      await hook.dispose();
      expect(vi.getTimerCount()).toBe(0);

      fetchMock.mockReturnValue(new Promise(() => {}));
      void hook.event({ event: { type: 'session.idle', properties: { sessionID: 'ses_hung' } } });

      const disposed = vi.fn();
      void hook.dispose().then(disposed);
      await vi.advanceTimersByTimeAsync(2000);

      expect(disposed).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores child sessions through default.server()', async () => {
    const { fetchMock, plugin } = await stubHookEnv();
    const [hook] = await loadWithV1Loader(plugin);

    await hook.event({
      event: {
        type: 'session.created',
        properties: { sessionID: 'ses_child', info: { id: 'ses_child', parentID: 'ses_parent' } },
      },
    });
    await hook.event({
      event: {
        type: 'session.status',
        properties: { sessionID: 'ses_child', status: { type: 'busy' } },
      },
    });
    for (const event of idleEvents('ses_child')) await hook.event({ event });
    expect(fetchMock).not.toHaveBeenCalled();

    for (const event of idleEvents('ses_parent')) await hook.event({ event });
    expect(hookTypes(fetchMock)).toEqual(['session', 'stop', 'session']);
  });

  it('maps session.status busy/idle for custom OpenAI-compatible providers', async () => {
    const { fetchMock, send } = await createEventHarness();

    await send({
      event: {
        type: 'session.status',
        properties: { sessionID: 'ses_unbar', status: { type: 'busy' } },
      },
    });
    await send({
      event: {
        type: 'session.status',
        properties: {
          sessionID: 'ses_unbar',
          status: { type: 'retry', attempt: 1, message: 'rate', next: 2 },
        },
      },
    });
    await send({
      event: {
        type: 'session.status',
        properties: { sessionID: 'ses_unbar', status: { type: 'idle' } },
      },
    });

    expect(hookTypes(fetchMock)).toEqual([
      'session',
      'start',
      'session',
      'start',
      'session',
      'stop',
    ]);
  });

  it('reports v1 idle events as stop so the sidebar spinner clears', async () => {
    const { fetchMock, send } = await createEventHarness();

    await send({
      event: { type: 'session.idle', properties: { sessionID: 'ses_v1' } },
    });

    expect(hookTypes(fetchMock)).toEqual(['session', 'stop']);
  });

  it('reports v2 execution lifecycle events as start and stop hooks', async () => {
    const { fetchMock, plugin } = await stubHookEnv();
    const events = [
      { type: 'session.execution.started', data: { sessionID: 'ses_v2' } },
      { type: 'session.execution.succeeded', data: { sessionID: 'ses_v2' } },
    ];
    const cleanup = plugin.default.setup({
      event: {
        async *subscribe() {
          yield* events;
        },
      },
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));

    expect(hookTypes(fetchMock)).toEqual(['session', 'start', 'session', 'stop']);
    cleanup();
  });

  it('clears interrupted v2 executions without reporting completion on subsequent idle events', async () => {
    const { fetchMock, plugin } = await stubHookEnv();
    const events = [
      { type: 'session.execution.started', data: { sessionID: 'ses_interrupted' } },
      {
        type: 'session.execution.interrupted',
        data: { sessionID: 'ses_interrupted', reason: 'user' },
      },
      ...idleEvents('ses_interrupted'),
    ];
    const cleanup = plugin.default.setup({
      event: {
        async *subscribe() {
          yield* events;
        },
      },
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6));

    expect(hookTypes(fetchMock)).toEqual([
      'session',
      'start',
      'session',
      'notification',
      'session',
      'session',
    ]);
    expect(JSON.parse((fetchMock.mock.calls[3][1] as RequestInit).body as string)).toEqual({
      title: 'OpenCode',
      message: 'OpenCode execution was interrupted.',
    });
    cleanup();
  });

  it.each(['session.error', 'session.execution.failed'])(
    'preserves %s across both idle events and late completion signals',
    async (type) => {
      const { fetchMock, send } = await createEventHarness();
      const sessionID = 'ses_failed';
      const details = { sessionID, error: { message: 'Provider failed' } };
      const events = [
        { type: 'session.status', properties: { sessionID, status: { type: 'busy' } } },
        type === 'session.error' ? { type, properties: details } : { type, data: details },
        ...idleEvents(sessionID),
        { type: 'session.execution.succeeded', data: { sessionID } },
        { type: 'session.execution.interrupted', data: { sessionID } },
      ];
      for (const event of events) await send({ event });

      expect(hookTypes(fetchMock).filter((hook) => hook !== 'session')).toEqual(['start', 'error']);
      expect(JSON.parse((fetchMock.mock.calls[3][1] as RequestInit).body as string)).toEqual({
        title: 'OpenCode error',
        message: 'Provider failed',
      });
    }
  );

  it.each(['busy', 'retry', 'session.execution.started'])(
    'allows the next turn to complete after %s resets a settled turn',
    async (start) => {
      const { fetchMock, send } = await createEventHarness();
      for (const outcome of [
        'session.error',
        'session.execution.interrupted',
        'session.execution.succeeded',
      ]) {
        const sessionID = `ses_${outcome}`;
        await send({ event: { type: outcome, properties: { sessionID } } });
        for (const event of idleEvents(sessionID)) await send({ event });
        await send({
          event:
            start === 'session.execution.started'
              ? { type: start, data: { sessionID } }
              : { type: 'session.status', properties: { sessionID, status: { type: start } } },
        });
        for (const event of idleEvents(sessionID)) await send({ event });
        await send({ event: { type: 'session.execution.succeeded', data: { sessionID } } });
      }

      expect(hookTypes(fetchMock).filter((hook) => hook !== 'session')).toEqual([
        'error',
        'start',
        'stop',
        'notification',
        'start',
        'stop',
        'stop',
        'start',
        'stop',
      ]);
    }
  );

  it('keeps terminal outcomes separate for interleaved sessions', async () => {
    const { fetchMock, send } = await createEventHarness();
    const events = [
      { type: 'session.error', properties: { sessionID: 'ses_failed' } },
      {
        type: 'session.status',
        properties: { sessionID: 'ses_other', status: { type: 'busy' } },
      },
      ...idleEvents('ses_failed'),
      ...idleEvents('ses_other'),
      ...idleEvents('ses_failed'),
    ];
    for (const event of events) await send({ event });

    expect(hookTypes(fetchMock).filter((hook) => hook !== 'session')).toEqual([
      'error',
      'start',
      'stop',
    ]);
  });

  it('ignores child session events', async () => {
    const { fetchMock, send } = await createEventHarness();

    await send({
      event: {
        type: 'session.created',
        properties: { info: { id: 'ses_child', parentID: 'ses_parent' } },
      },
    });
    await send({
      event: {
        type: 'session.status',
        properties: { sessionID: 'ses_child', status: { type: 'idle' } },
      },
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('records child sessions when session info is in data', async () => {
    const { fetchMock, send } = await createEventHarness();

    await send({
      event: {
        type: 'session.created',
        data: { info: { id: 'ses_child_data', parentID: 'ses_parent' } },
      },
    });
    await send({
      event: {
        type: 'session.status',
        data: { sessionID: 'ses_child_data', status: { type: 'idle' } },
      },
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('declares start so Enter no longer owns the working spinner', () => {
    expect(provider.capabilities.hooks).toEqual({
      kind: 'plugin',
      scope: 'global',
      supportedEvents: ['notification', 'start', 'stop', 'session'],
    });
  });
});
