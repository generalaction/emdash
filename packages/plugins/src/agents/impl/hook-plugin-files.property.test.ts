/**
 * Properties of the hook plugins Emdash drops into OpenCode-style agents (OpenCode, Kilo Code,
 * MiMo Code), for every sequence of agent events and any hook endpoint behaviour:
 * - every session id posted to Emdash is one the provider accepts for resume (its validator, or
 *   `ses…` where the provider has none);
 * - a POST to an endpoint that never answers is abandoned at its deadline, so the agent's event
 *   handler returns (`AbortSignal.timeout` runs on fake time here);
 * - handling an event never throws, even when the endpoint fails.
 *
 * Guards (each fails with the defect put back):
 * - 0820a2311d (#2556) Kilo Code awaited the hook POST with no timeout, hanging on a stuck endpoint
 * - d7e9558c9a (#2743) MiMo Code posted non-session ids (a UUID) as the session to resume
 */
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pluginRegistry } from '../registry';
import { KILOCODE_PLUGIN_CONTENT } from './kilocode/plugin-file';
import { MIMOCODE_PLUGIN_CONTENT } from './mimocode/plugin-file';
import { OPENCODE_PLUGIN_CONTENT } from './opencode/plugin-file';

/** The slow-property timeout from the testing workflow: it scales with the run count. */
const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

/** The longest a hook POST may wait for the endpoint. */
const HOOK_DEADLINE_MS = 2_000;

/** `signal`: whether the plugin bounds each POST with a deadline (checked against a silent endpoint). */
const PLUGINS = [
  { id: 'opencode', content: OPENCODE_PLUGIN_CONTENT, signal: false },
  { id: 'kilocode', content: KILOCODE_PLUGIN_CONTENT, signal: true },
  { id: 'mimocode', content: MIMOCODE_PLUGIN_CONTENT, signal: false },
];

async function loadPlugin(content: string) {
  const source = Buffer.from(content).toString('base64');
  return import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
}

const sessionLike = fc.oneof(
  fc.stringMatching(/^ses_[A-Za-z0-9]{4,20}$/),
  fc.stringMatching(/^(msg|prt|evt|tool)_[A-Za-z0-9]{4,12}$/),
  fc.uuid(),
  fc.constantFrom('', ' ', 'ses', ' ses_x ')
);
const event = fc.record(
  {
    type: fc.constantFrom(
      'session.created',
      'session.updated',
      'session.status',
      'session.idle',
      'session.error',
      'message.updated',
      'message.part.updated',
      'permission.updated',
      'tool.execute.before'
    ),
    properties: fc.record(
      {
        sessionID: sessionLike,
        info: fc.record({ id: sessionLike }, { requiredKeys: [] }),
        status: fc.record({ type: fc.constantFrom('busy', 'idle', 'retry') }),
      },
      { requiredKeys: [] }
    ),
  },
  { requiredKeys: ['type'] }
);
const endpoint = fc.constantFrom('ok', 'rejects');

describe.each(PLUGINS)('$id hook plugin', ({ id, content, signal }) => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('posts only resumable session ids and never throws', async () => {
    const validate =
      pluginRegistry.get(id)!.behavior.sessions?.validateSessionId ??
      ((value: string) => value.startsWith('ses'));
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-1');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await fc.assert(
      fc.asyncProperty(
        fc.array(event, { minLength: 1, maxLength: 8 }),
        endpoint,
        async (events, mode) => {
          fetchMock.mockReset();
          fetchMock.mockImplementation(() =>
            mode === 'ok'
              ? Promise.resolve(new Response())
              : Promise.reject(new TypeError('fetch failed'))
          );
          const plugin = await loadPlugin(content);
          const { event: send } = await plugin.EmdashNotifications();
          for (const item of events) await send({ event: item });
          for (const [, init] of fetchMock.mock.calls) {
            const request = init as RequestInit;
            const headers = new Headers(request.headers);
            if (headers.get('X-Emdash-Event-Type') === 'session') {
              const { sessionId } = JSON.parse(String(request.body)) as { sessionId: string };
              expect(validate(sessionId)).toBe(true);
            }
          }
        }
      )
    );
  });

  it.runIf(signal)(
    'abandons a POST the endpoint never answers at its deadline',
    { timeout: TIMEOUT },
    async () => {
      vi.stubEnv('EMDASH_HOOK_PORT', '9876');
      vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
      vi.stubEnv('EMDASH_PTY_ID', 'pty-1');
      // An endpoint that never answers: the request ends only when its signal aborts.
      const fetchMock = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          })
      );
      vi.stubGlobal('fetch', fetchMock);

      await fc.assert(
        fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 4 }), async (events) => {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          // Node's `AbortSignal.timeout` does not run on fake timers; this one does.
          const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
            const controller = new AbortController();
            setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
            return controller.signal;
          });
          try {
            const plugin = await loadPlugin(content);
            const { event: send } = await plugin.EmdashNotifications();
            for (const item of events) {
              fetchMock.mockClear();
              let settled = false;
              const handled = Promise.resolve(send({ event: item })).finally(() => {
                settled = true;
              });
              // An event sends at most two POSTs in turn; each is abandoned at its own deadline.
              for (let post = 0; post < 2 && !settled; post++) {
                await vi.advanceTimersByTimeAsync(HOOK_DEADLINE_MS);
              }
              expect(settled).toBe(true);
              await handled;
              for (const [, init] of fetchMock.mock.calls) expect(init?.signal?.aborted).toBe(true);
            }
          } finally {
            timeout.mockRestore();
            vi.useRealTimers();
          }
        }),
        { interruptAfterTimeLimit: 0.8 * TIMEOUT, markInterruptAsFailure: true }
      );
    }
  );
});
