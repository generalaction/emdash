import fc from 'fast-check';
import { transformSync } from 'rolldown/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryFs } from '../../testing/memory-fs';
import { provider } from './index';
import { AMP_PLUGIN_CONTENT } from './plugin-file';

/** The longest a hook POST may wait for the endpoint. */
const HOOK_DEADLINE_MS = 2_000;

/** The slow-property timeout from the testing workflow: it scales with the run count. */
const PROPERTY_TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

const EVENTS = [
  { name: 'session.start', type: 'session', extra: {} },
  { name: 'agent.start', type: 'start', extra: {} },
  { name: 'agent.end', type: 'stop', extra: { message: 'Task completed' } },
] as const;

type EventName = (typeof EVENTS)[number]['name'];
type EndpointMode = 'ok' | 'rejects' | 'hangs';
type Handler = (event: { thread: { id: string } }) => Promise<void>;

/** Runs the installed plugin source itself (types stripped) and returns the handlers it registers. */
async function loadHandlers(): Promise<Record<EventName, Handler>> {
  const { code, errors } = transformSync('emdash-hook.ts', AMP_PLUGIN_CONTENT);
  expect(errors).toEqual([]);
  const source = Buffer.from(code).toString('base64');
  const plugin = await import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
  const handlers: Record<string, Handler> = {};
  plugin.default({
    on(name: string, handler: Handler) {
      handlers[name] = handler;
    },
  });
  expect(Object.keys(handlers).sort()).toEqual(EVENTS.map(({ name }) => name).sort());
  return handlers as Record<EventName, Handler>;
}

/** A hook endpoint; one that hangs ends a request only when the request's signal aborts. */
function respond(mode: EndpointMode, init?: RequestInit): Promise<Response> {
  if (mode === 'ok') return Promise.resolve(new Response());
  if (mode === 'rejects') return Promise.reject(new TypeError('fetch failed'));
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });
}

/** Fakes timers, including `AbortSignal.timeout`, which Node does not run on fake timers. */
function fakeTime(): () => void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
    return controller.signal;
  });
  return () => {
    timeout.mockRestore();
    vi.useRealTimers();
  };
}

/** Starts a handler and records how it settles, so a handler that never settles cannot hang a test. */
function track(handled: Promise<void>) {
  const outcome: { state: 'pending' | 'resolved' | 'rejected' } = { state: 'pending' };
  handled.then(
    () => (outcome.state = 'resolved'),
    () => (outcome.state = 'rejected')
  );
  return outcome;
}

describe('amp plugin hooks', () => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

  beforeEach(() => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_HOOK_TOKEN', 'token');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-amp');
    fetchMock.mockReset();
    fetchMock.mockImplementation((_url, init) => respond('ok', init));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('installs the plugin under the Amp config directory', async () => {
    const plugins = provider.behavior.plugins;
    expect(plugins?.resolveConfigRoot({ env: {}, homeDir: '/home/ada', platform: 'linux' })).toBe(
      '/home/ada/.amp'
    );

    const fs = createMemoryFs();
    const written = await plugins?.installPlugin(fs, { kind: 'global' });

    expect(written).toEqual(['plugins/emdash-hook.ts']);
    expect(await fs.read('plugins/emdash-hook.ts')).toContain(AMP_PLUGIN_CONTENT);
  });

  it.each(EVENTS)('posts $name as a bounded $type hook', async ({ name, type, extra }) => {
    const handlers = await loadHandlers();

    await handlers[name]({ thread: { id: 'T-1' } });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:9876/hook');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      'Content-Type': 'application/json',
      'X-Emdash-Token': 'nonce',
      'X-Emdash-Pty-Id': 'pty-amp',
      'X-Emdash-Event-Type': type,
    });
    expect(JSON.parse(String(init?.body))).toEqual({ ...extra, session_id: 'T-1' });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);
  });

  it.each(EVENTS)('abandons $name at the deadline when nothing answers', async ({ name }) => {
    fetchMock.mockImplementation((_url, init) => respond('hangs', init));
    const handlers = await loadHandlers();
    const restoreTime = fakeTime();
    try {
      const outcome = track(handlers[name]({ thread: { id: 'T-1' } }));

      await vi.advanceTimersByTimeAsync(HOOK_DEADLINE_MS - 1);
      expect(outcome.state).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);

      expect(outcome.state).toBe('resolved');
      expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      restoreTime();
    }
  });

  it('falls back to EMDASH_HOOK_TOKEN when there is no nonce', async () => {
    vi.stubEnv('EMDASH_HOOK_NONCE', undefined);
    const handlers = await loadHandlers();

    await handlers['session.start']({ thread: { id: 'T-1' } });

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get('X-Emdash-Token')).toBe('token');
  });

  it.each([
    { missing: ['EMDASH_HOOK_PORT'] },
    { missing: ['EMDASH_HOOK_NONCE', 'EMDASH_HOOK_TOKEN'] },
    { missing: ['EMDASH_PTY_ID'] },
  ])('posts nothing without $missing', async ({ missing }) => {
    for (const name of missing) vi.stubEnv(name, undefined);
    const handlers = await loadHandlers();

    for (const { name } of EVENTS) await handlers[name]({ thread: { id: 'T-1' } });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  // For every sequence of Amp events and any endpoint behaviour, each handler resolves (never
  // throws), at once when the endpoint answers or fails and at the deadline when it hangs.
  it(
    'settles every event sequence by the deadline without throwing',
    { timeout: PROPERTY_TIMEOUT },
    async () => {
      const handlers = await loadHandlers();
      const step = fc.record({
        event: fc.constantFrom(...EVENTS),
        mode: fc.constantFrom<EndpointMode>('ok', 'rejects', 'hangs'),
        threadId: fc.oneof(fc.stringMatching(/^T-[a-f0-9-]{1,36}$/), fc.string({ unit: 'binary' })),
      });

      await fc.assert(
        fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 8 }), async (steps) => {
          const restoreTime = fakeTime();
          try {
            for (const { event, mode, threadId } of steps) {
              fetchMock.mockReset();
              fetchMock.mockImplementation((_url, init) => respond(mode, init));

              const outcome = track(handlers[event.name]({ thread: { id: threadId } }));
              await vi.advanceTimersByTimeAsync(HOOK_DEADLINE_MS - 1);
              expect(outcome.state).toBe(mode === 'hangs' ? 'pending' : 'resolved');
              await vi.advanceTimersByTimeAsync(1);
              expect(outcome.state).toBe('resolved');

              expect(fetchMock).toHaveBeenCalledTimes(1);
              const init = fetchMock.mock.calls[0]?.[1];
              expect(new Headers(init?.headers).get('X-Emdash-Event-Type')).toBe(event.type);
              expect(JSON.parse(String(init?.body))).toEqual({
                ...event.extra,
                session_id: threadId,
              });
              if (mode === 'hangs') expect(init?.signal?.aborted).toBe(true);
            }
          } finally {
            restoreTime();
          }
        }),
        { interruptAfterTimeLimit: 0.8 * PROPERTY_TIMEOUT, markInterruptAsFailure: true }
      );
    }
  );
});
