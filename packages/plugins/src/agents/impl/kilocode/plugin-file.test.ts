import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { provider } from './index';
import { KILOCODE_PLUGIN_CONTENT } from './plugin-file';

function createMemoryFs(): PluginFs & { files: Map<string, string> } {
  const files = new Map<string, string>();

  return {
    files,
    async read(path) {
      return files.get(path) ?? null;
    },
    async write(path, content) {
      files.set(path, content);
    },
    async delete(path) {
      files.delete(path);
    },
    async exists(path) {
      return files.has(path);
    },
    async list(path) {
      return [...files.keys()].filter((file) => file.startsWith(path));
    },
  };
}

describe('kilocode plugin hooks', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('installs the emdash notifications plugin relative to the global Kilo root', async () => {
    const fs = createMemoryFs();

    const written = await provider.behavior.plugins?.installPlugin(fs, { kind: 'global' });

    expect(written).toEqual(['plugin/emdash-notifications.js']);
    const content = await fs.read('plugin/emdash-notifications.js');
    expect(content).toContain('export const EmdashNotifications');
    expect(content).toContain('X-Emdash-Event-Type');
    expect(content).toContain("event.type === 'session.idle'");
    expect(content).toContain("event.type === 'session.error'");
    expect(content).toContain('getKiloSessionId');
  });

  it('idle after error posts nothing', async () => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-kilo');
    const fetchMock = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal('fetch', fetchMock);
    const source = Buffer.from(KILOCODE_PLUGIN_CONTENT).toString('base64');
    const plugin = await import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
    const hooks = await plugin.EmdashNotifications();

    await hooks.event({ event: { type: 'session.error', properties: { sessionID: 'ses_kilo' } } });
    await hooks.event({ event: { type: 'session.idle', properties: { sessionID: 'ses_kilo' } } });

    expect(
      fetchMock.mock.calls
        .map(([, init]) => new Headers((init as RequestInit).headers).get('X-Emdash-Event-Type'))
        .filter((type) => type !== 'session')
    ).toEqual(['error']);
  });

  it('ignores child session events', async () => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-kilo-child');
    const fetchMock = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal('fetch', fetchMock);
    const source = Buffer.from(KILOCODE_PLUGIN_CONTENT).toString('base64');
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

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('re-enables idle notifications after a busy turn delivered in event data', async () => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-kilo');
    const fetchMock = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal('fetch', fetchMock);
    const source = Buffer.from(KILOCODE_PLUGIN_CONTENT).toString('base64');
    const plugin = await import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
    const hooks = await plugin.EmdashNotifications();

    await hooks.event({ event: { type: 'session.idle', data: { sessionID: 'ses_kilo' } } });
    await hooks.event({
      event: {
        type: 'session.updated',
        data: { sessionID: 'ses_kilo', status: { type: 'busy' } },
      },
    });
    await hooks.event({ event: { type: 'session.idle', data: { sessionID: 'ses_kilo' } } });

    expect(
      fetchMock.mock.calls
        .map(([, init]) => new Headers((init as RequestInit).headers).get('X-Emdash-Event-Type'))
        .filter((type) => type !== 'session')
    ).toEqual(['notification', 'notification']);
  });
});
