import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockHookEndpoint } from '../../testing/mock-hook-endpoint';
import { MIMOCODE_PLUGIN_CONTENT } from './plugin-file';

describe('MiMo Code plugin hooks', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('idle after error posts nothing', async () => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-mimo');
    const endpoint = mockHookEndpoint();
    const source = Buffer.from(MIMOCODE_PLUGIN_CONTENT).toString('base64');
    const plugin = await import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
    const hooks = await plugin.EmdashNotifications();

    await hooks.event({ event: { type: 'session.error', properties: { sessionID: 'ses_mimo' } } });
    await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'ses_mimo' } } });

    expect(endpoint.hookTypes().filter((type) => type !== 'session')).toEqual(['error']);
  });

  it('ignores child session events', async () => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-mimo-child');
    const endpoint = mockHookEndpoint();
    const source = Buffer.from(MIMOCODE_PLUGIN_CONTENT).toString('base64');
    const plugin = await import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
    const hooks = await plugin.EmdashNotifications();

    await hooks.event({
      event: {
        type: 'session.created',
        data: { info: { id: 'ses_child', parentID: 'ses_parent' } },
      },
    });
    await hooks.event({
      event: { type: 'session.idle', data: { sessionID: 'ses_child' } },
    });

    expect(endpoint.connect).not.toHaveBeenCalled();
  });

  it('re-enables idle notifications after a busy turn delivered in event data', async () => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-mimo');
    const endpoint = mockHookEndpoint();
    const source = Buffer.from(MIMOCODE_PLUGIN_CONTENT).toString('base64');
    const plugin = await import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
    const hooks = await plugin.EmdashNotifications();

    await hooks.event({ event: { type: 'session.idle', data: { sessionID: 'ses_mimo' } } });
    await hooks.event({
      event: {
        type: 'session.updated',
        data: { sessionID: 'ses_mimo', status: { type: 'busy' } },
      },
    });
    await hooks.event({ event: { type: 'session.idle', data: { sessionID: 'ses_mimo' } } });

    expect(endpoint.hookTypes().filter((type) => type !== 'session')).toEqual([
      'notification',
      'notification',
    ]);
  });
});
