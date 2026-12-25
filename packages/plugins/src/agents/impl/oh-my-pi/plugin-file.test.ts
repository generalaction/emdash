import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { provider } from './index';
import { OH_MY_PI_EXTENSION_CONTENT } from './plugin-file';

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

describe('oh-my-pi plugin hooks', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('resolves the OMP agent directory from its documented environment hierarchy', () => {
    const resolveConfigRoot = provider.behavior.plugins?.resolveConfigRoot;
    expect(resolveConfigRoot).toBeDefined();

    expect(resolveConfigRoot?.({ env: {}, homeDir: '/home/ada', platform: 'linux' })).toBe(
      '/home/ada/.omp/agent'
    );
    expect(
      resolveConfigRoot?.({
        env: { PI_CONFIG_DIR: '.custom-omp' },
        homeDir: '/home/ada',
        platform: 'linux',
      })
    ).toBe('/home/ada/.custom-omp/agent');
    expect(
      resolveConfigRoot?.({
        env: {
          PI_CODING_AGENT_DIR: '/configs/omp-agent',
          PI_CONFIG_DIR: '.ignored',
        },
        homeDir: '/home/ada',
        platform: 'linux',
      })
    ).toBe('/configs/omp-agent');
  });

  it('installs an OMP extension that reports turn completion from session_stop', async () => {
    const fs = createMemoryFs();

    const written = await provider.behavior.plugins?.installPlugin(fs, { kind: 'global' });

    expect(written).toEqual(['extensions/emdash-hook.ts']);
    const content = await fs.read('extensions/emdash-hook.ts');
    expect(content).toContain("pi.on('session_stop'");
    expect(content).toContain("pi.on('agent_start'");
    expect(content).toContain('stopNotified = false');
    expect(content).toContain('event.session_file');
    expect(content).toContain("notifyEmdash('stop'");
    expect(content).toContain("pi.on('session_shutdown', async ()");
  });

  it('reports stop for every agent turn', async () => {
    vi.stubEnv('EMDASH_HOOK_PORT', '9876');
    vi.stubEnv('EMDASH_HOOK_NONCE', 'nonce');
    vi.stubEnv('EMDASH_PTY_ID', 'pty-omp');
    const fetchMock = vi.fn().mockResolvedValue(new Response());
    vi.stubGlobal('fetch', fetchMock);
    const source = Buffer.from(OH_MY_PI_EXTENSION_CONTENT).toString('base64');
    const plugin = await import(`data:text/javascript;base64,${source}#${crypto.randomUUID()}`);
    const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
    plugin.default({
      on(name: string, handler: (...args: unknown[]) => Promise<void>) {
        handlers.set(name, handler);
      },
    });

    await handlers.get('agent_start')?.();
    await handlers.get('agent_end')?.();
    await handlers.get('agent_start')?.();
    await handlers.get('agent_end')?.();

    expect(
      fetchMock.mock.calls.map(([, init]) =>
        new Headers((init as RequestInit).headers).get('X-Emdash-Event-Type')
      )
    ).toEqual(['stop', 'stop']);
  });
});
