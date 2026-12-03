import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PluginFs } from '#primitives/plugin-fs/api';
import { geminiMcpAdapter, qwenMcpAdapter } from './mcp';

function createMemoryFs(initial: Record<string, string>): PluginFs & { get(path: string): string } {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get: (path) => store.get(path) ?? '',
    read: async (path) => store.get(path) ?? null,
    write: async (path, content) => void store.set(path, content),
    delete: async (path) => void store.delete(path),
    exists: async (path) => store.has(path),
    list: async () => [],
  };
}

// Keys the adapter translates (`httpUrl` <-> `url`, `type`), plus `name`, which the shared
// reader uses for the server's own name. Every other key is a setting Emdash must carry over.
const TRANSLATED_KEYS = new Set(['httpUrl', 'url', 'type', 'transport', 'name', 'headers']);

const json: fc.Arbitrary<unknown> = fc.oneof(
  fc.boolean(),
  fc.integer(),
  fc.string(),
  fc.array(fc.string(), { maxLength: 3 }),
  fc.dictionary(fc.string({ minLength: 1, maxLength: 5 }), fc.oneof(fc.boolean(), fc.string()), {
    maxKeys: 3,
  })
);

const settings = fc.dictionary(
  fc.oneof(
    fc.constantFrom(
      'timeout',
      'enabled',
      'oauth',
      'trust',
      'description',
      'includeTools',
      'excludeTools',
      'authProviderType',
      'cwd',
      'env'
    ),
    fc.stringMatching(/^[a-z][a-zA-Z]{0,7}$/)
  ),
  json,
  { maxKeys: 5 }
);

const headers = fc.option(
  fc.dictionary(fc.constantFrom('Authorization', 'X-Key'), fc.string({ maxLength: 8 }), {
    minKeys: 1,
  }),
  { nil: undefined }
);

// Native Gemini/Qwen entries: streamable HTTP (`httpUrl`), SSE (`url`) and stdio (`command`).
const nativeEntry = fc
  .oneof(
    fc.record({ httpUrl: fc.webUrl(), headers, settings }),
    fc.record({ url: fc.webUrl(), headers, settings }),
    fc.record({
      command: fc.constantFrom('npx', 'node'),
      headers: fc.constant(undefined),
      settings,
    })
  )
  .map(({ settings: extra, ...base }) => {
    const entry: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(extra)) {
      if (!TRANSLATED_KEYS.has(key) && key !== 'command') entry[key] = value;
    }
    for (const [key, value] of Object.entries(base)) if (value !== undefined) entry[key] = value;
    return entry;
  });

describe.each([
  ['qwen', qwenMcpAdapter('settings.json')],
  ['gemini', geminiMcpAdapter('settings.json')],
])('%s MCP config', (_id, adapter) => {
  it('keeps timeout, enabled and oauth of an HTTP server when another server is added', async () => {
    const remoteDocs = {
      httpUrl: 'https://docs.example/mcp',
      headers: { Authorization: 'Bearer t' },
      timeout: 30000,
      enabled: false,
      oauth: { enabled: true, clientId: 'abc' },
    };
    const fs = createMemoryFs({
      'settings.json': JSON.stringify({ mcpServers: { 'remote-docs': remoteDocs } }),
    });
    const regs = await adapter.readServers(fs);
    await adapter.writeServers(fs, [...regs, { name: 'probe', transport: 'stdio', command: 'x' }]);

    const saved = JSON.parse(fs.get('settings.json')).mcpServers['remote-docs'];
    expect(saved).toEqual({
      ...remoteDocs,
      headers: { Authorization: 'Bearer t', Accept: 'application/json, text/event-stream' },
    });
  });

  it('keeps every field of the servers a save did not edit', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.stringMatching(/^[a-z][\w-]{0,7}$/), nativeEntry, { maxKeys: 4 }),
        async (servers) => {
          const fs = createMemoryFs({
            'settings.json': JSON.stringify({ theme: 'x', mcpServers: servers }),
          });
          // What Settings › MCP does when it saves another server: read, add, write all back.
          const regs = (await adapter.readServers(fs)).filter((reg) => reg.name !== 'emdash-new');
          await adapter.writeServers(fs, [
            ...regs,
            { name: 'emdash-new', transport: 'stdio', command: 'echo' },
          ]);

          const after = JSON.parse(fs.get('settings.json')) as {
            theme: string;
            mcpServers: Record<string, Record<string, unknown>>;
          };
          expect(after.theme).toBe('x');
          for (const [name, before] of Object.entries(servers)) {
            if (name === 'emdash-new') continue;
            const saved = after.mcpServers[name];
            for (const [key, value] of Object.entries(before)) {
              if (key === 'headers') {
                expect(saved.headers).toMatchObject(value as object);
              } else {
                expect(saved[key], `${name}.${key}`).toEqual(value);
              }
            }
          }
        }
      )
    );
  });
});
