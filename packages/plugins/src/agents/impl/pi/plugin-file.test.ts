import { transformSync } from 'rolldown/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryFs } from '../../testing/memory-fs';
import { mockHookEndpoint } from '../../testing/mock-hook-endpoint';
import { provider } from './index';
import { PI_EXTENSION_CONTENT } from './plugin-file';

type Handler = (...args: unknown[]) => Promise<void>;

/** Runs the extension source itself (types stripped) and returns the handlers it registers. */
async function loadExtension() {
  const { code, errors } = transformSync('emdash-hook.ts', PI_EXTENSION_CONTENT);
  expect(errors).toEqual([]);
  const source = Buffer.from(code).toString('base64');
  const extension = await import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
  const handlers = new Map<string, Handler>();
  const processHandlers = new Map<unknown, (value: unknown) => void>();
  vi.spyOn(process, 'once').mockImplementation((event, handler) => {
    processHandlers.set(event, handler);
    return process;
  });
  extension.default({ on: (name: string, handler: Handler) => handlers.set(name, handler) });
  return {
    send: (name: string, ...args: unknown[]) => handlers.get(name)!(...args),
    raise: (name: string, value: unknown) => processHandlers.get(name)!(value),
  };
}

const session = (file: string | undefined) => ({ sessionManager: { getSessionFile: () => file } });

describe('pi plugin hooks', () => {
  it('resolves the Pi agent directory and honors PI_CODING_AGENT_DIR', () => {
    const resolveConfigRoot = provider.behavior.plugins?.resolveConfigRoot;
    expect(resolveConfigRoot).toBeDefined();

    expect(resolveConfigRoot?.({ env: {}, homeDir: '/home/ada', platform: 'linux' })).toBe(
      '/home/ada/.pi/agent'
    );
    expect(
      resolveConfigRoot?.({
        env: { PI_CODING_AGENT_DIR: '/configs/pi-agent' },
        homeDir: '/home/ada',
        platform: 'linux',
      })
    ).toBe('/configs/pi-agent');
  });

  it('installs a session hook that can report the active Pi session file', async () => {
    const fs = createMemoryFs();

    const written = await provider.behavior.plugins?.installPlugin(fs, { kind: 'global' });

    expect(written).toEqual(['extensions/emdash-hook.ts']);
    const content = await fs.read('extensions/emdash-hook.ts');
    expect(content).toContain("eventType: 'stop' | 'error' | 'notification' | 'session'");
    expect(content).toContain("pi.on('session_start'");
    expect(content).toContain('ctx.sessionManager.getSessionFile()');
    expect(content).toContain("notifyEmdash('session'");
  });
});

describe('pi extension', () => {
  let endpoint: ReturnType<typeof mockHookEndpoint>;

  beforeEach(() => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_HOOK_TOKEN', 'token');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-pi');
    endpoint = mockHookEndpoint();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reports the session file, each finished turn and the end of the session', async () => {
    const { send } = await loadExtension();

    await send('session_start', {}, session(undefined));
    await send('session_start', {}, session('/sessions/héllo.jsonl'));
    await send('agent_end');
    await send('agent_end');
    await send('session_shutdown', { reason: 'reload' });
    await send('session_shutdown', { reason: 'quit' });

    expect(endpoint.requests.map(({ type, body }) => ({ type, body }))).toEqual([
      { type: 'session', body: { providerSessionId: '/sessions/héllo.jsonl' } },
      { type: 'stop', body: { message: 'Task completed' } },
      { type: 'stop', body: { message: 'Task completed' } },
      { type: 'stop', body: { message: 'Session ended' } },
    ]);
    expect(endpoint.requests[0].headers).toMatchObject({
      'X-Emdash-Token': 'nonce',
      'X-Emdash-Pty-Id': 'pty-pi',
    });
  });

  it('reports uncaught errors and unhandled rejections', async () => {
    const { raise } = await loadExtension();

    raise('uncaughtException', new Error('boom'));
    raise('unhandledRejection', 42);

    expect(endpoint.requests.map(({ type, body }) => ({ type, body }))).toEqual([
      { type: 'error', body: { message: 'boom' } },
      { type: 'error', body: { message: 'Pi exited with an error' } },
    ]);
  });

  it('falls back to EMDASH_HOOK_TOKEN when there is no nonce', async () => {
    vi.stubEnv('EMDASH_HOOK_NONCE', undefined);
    const { send } = await loadExtension();
    await send('agent_end');
    expect(endpoint.requests[0].headers['X-Emdash-Token']).toBe('token');
  });

  it.each([
    { missing: ['EMDASH_HOOK_PORT'] },
    { missing: ['EMDASH_HOOK_NONCE', 'EMDASH_HOOK_TOKEN'] },
    { missing: ['EMDASH_PTY_ID'] },
  ])('posts nothing without $missing', async ({ missing }) => {
    for (const name of missing) vi.stubEnv(name, undefined);
    const { send } = await loadExtension();
    await send('agent_end');
    expect(endpoint.connect).not.toHaveBeenCalled();
  });

  it('resolves when the endpoint refuses the connection', async () => {
    endpoint.setMode('rejects');
    const { send } = await loadExtension();
    await expect(send('agent_end')).resolves.toBeUndefined();
  });
});
