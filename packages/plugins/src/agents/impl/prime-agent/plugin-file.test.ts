import { transformSync } from 'rolldown/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockHookEndpoint } from '../../testing/mock-hook-endpoint';
import { PRIME_AGENT_EXTENSION_CONTENT } from './plugin-file';

type Handler = (...args: unknown[]) => Promise<void>;

/** Runs the extension source itself (types stripped) and returns the handlers it registers. */
async function loadExtension() {
  const { code, errors } = transformSync('emdash-hook.ts', PRIME_AGENT_EXTENSION_CONTENT);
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

describe('prime-agent extension', () => {
  let endpoint: ReturnType<typeof mockHookEndpoint>;

  beforeEach(() => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_HOOK_TOKEN', 'token');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-prime');
    endpoint = mockHookEndpoint();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('reports the session file, each start and one stop per turn', async () => {
    const { send } = await loadExtension();

    await send('session_start', {}, session(undefined));
    await send('session_start', {}, session('/sessions/héllo.jsonl'));
    await send('agent_start');
    await send('agent_end');
    await send('agent_end');
    await send('agent_start');
    await send('session_shutdown', { reason: 'reload' });
    await send('session_shutdown', { reason: 'quit' });

    expect(endpoint.requests.map(({ type, body }) => ({ type, body }))).toEqual([
      { type: 'session', body: { providerSessionId: '/sessions/héllo.jsonl' } },
      { type: 'start', body: {} },
      { type: 'stop', body: { message: 'Task completed' } },
      { type: 'start', body: {} },
      { type: 'stop', body: { message: 'Session ended' } },
    ]);
    expect(endpoint.requests[0].headers).toMatchObject({
      'X-Emdash-Token': 'nonce',
      'X-Emdash-Pty-Id': 'pty-prime',
    });
  });

  it('reports uncaught errors and unhandled rejections', async () => {
    const { raise } = await loadExtension();

    raise('uncaughtException', new Error('boom'));
    raise('unhandledRejection', 42);

    expect(endpoint.requests.map(({ type, body }) => ({ type, body }))).toEqual([
      { type: 'error', body: { message: 'boom' } },
      { type: 'error', body: { message: 'Prime Agent exited with an error' } },
    ]);
  });

  it('falls back to EMDASH_HOOK_TOKEN when there is no nonce', async () => {
    vi.stubEnv('EMDASH_HOOK_NONCE', undefined);
    const { send } = await loadExtension();
    await send('agent_start');
    expect(endpoint.requests[0].headers['X-Emdash-Token']).toBe('token');
  });

  it.each([
    { missing: ['EMDASH_HOOK_PORT'] },
    { missing: ['EMDASH_HOOK_NONCE', 'EMDASH_HOOK_TOKEN'] },
    { missing: ['EMDASH_PTY_ID'] },
  ])('posts nothing without $missing', async ({ missing }) => {
    for (const name of missing) vi.stubEnv(name, undefined);
    const { send } = await loadExtension();
    await send('agent_start');
    expect(endpoint.connect).not.toHaveBeenCalled();
  });

  it('resolves when the endpoint refuses the connection', async () => {
    endpoint.setMode('rejects');
    const { send } = await loadExtension();
    await expect(send('agent_start')).resolves.toBeUndefined();
  });
});
