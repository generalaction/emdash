/**
 * Properties of every provider's MCP config adapter, for every set of canonical MCP servers (any
 * names, including `__proto__` and `constructor`, any field values) and every config file the user
 * already has:
 * - writing the servers and reading them back gives the same canonical servers (agents that reject
 *   `oauth: false` leave it out, and Prime Agent keeps only whether OAuth is on);
 * - the user's other settings in the file survive the write;
 * - removing one server removes exactly that server and keeps everything else;
 * - writing the same servers twice leaves the same file;
 * - removing a server that is not configured (`constructor`, say) writes nothing.
 *
 * Guards (each fails with the defect put back):
 * - dfe6d6936e (#3483) prototype-chain lookups: removing an absent `__proto__` server rewrote files
 * - b39949b266 (#3059) Prime Agent dropped canonical fields (`oauth`, `cwd`, `timeout`) on write
 * - 324c9305c0 (#2641) OpenCode wrote every MCP server as enabled, re-enabling disabled ones
 * - cee9e971b5 (#4046) Bob read `oauth: false` back as `{ enabled: false }`
 * - 408955a213 Prime Agent wrote `oauth: { enabled: false, ... }` as `oauth: true`
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  mcpServerToRegistration,
  registrationToMcpServer,
  type McpServer,
} from '@emdash/core/primitives/mcp/api';
import { AgentConfigRuntime } from '@emdash/core/runtimes/agent-config/node';
import { AgentPluginHost } from '@emdash/core/services/agent-plugins/api/plugins';
import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import { createLocalPluginFs } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import type { IExecutionContext } from '@emdash/core/services/exec/api';
import { createScope } from '@emdash/shared/concurrency';
import { noopLogger } from '@emdash/shared/logger';
import fc from 'fast-check';
import { parse as parseTOML, stringify as stringifyTOML } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { pluginRegistry } from '../registry';

function memoryFs(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const writes: string[] = [];
  const fs: PluginFs = {
    read: async (path) => store.get(path) ?? null,
    write: async (path, content) => {
      writes.push(path);
      store.set(path, content);
    },
    delete: async (path) => void store.delete(path),
    exists: async (path) => store.has(path),
    list: async () => [],
  };
  return { fs, store, writes };
}

const allMcpAdapters = pluginRegistry
  .getAll()
  .filter((plugin) => plugin.capabilities.mcp.kind === 'supported' && plugin.behavior.mcp)
  .map((plugin) => plugin.metadata.id);

/** Agents that reject `oauth: false`, so their adapters leave the opt-out out. */
const OAUTH_FALSE_DROPPED = new Set(['codex', 'claude', 'droid']);

const text = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 12 });
const word = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,10}$/);
const serverName = fc.oneof(
  fc.stringMatching(/^[a-z][a-z0-9-]{0,15}$/),
  fc.constantFrom('__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty'),
  fc.constantFrom('my.server', 'with space', 'ünïcode', 'a"b', "it's")
);
const stringMap = fc.dictionary(word, text, { minKeys: 1, maxKeys: 3 });

const stdioServer = fc.record(
  {
    command: text,
    args: fc.array(text, { minLength: 1, maxLength: 4 }),
    env: stringMap,
    enabled: fc.boolean(),
    cwd: text,
    timeout: fc.integer({ min: 1, max: 600_000 }),
  },
  { requiredKeys: ['command'] }
);
const httpServer = fc.record(
  {
    url: fc.webUrl(),
    headers: stringMap,
    enabled: fc.boolean(),
    timeout: fc.integer({ min: 1, max: 600_000 }),
    oauth: fc.oneof(
      fc.constant(false as const),
      fc.record({ enabled: fc.boolean(), clientId: text }, { requiredKeys: [] })
    ),
  },
  { requiredKeys: ['url'] }
);

function serversFor(transports: string[]) {
  const kinds = [
    ...(transports.includes('stdio')
      ? [stdioServer.map((s) => ({ ...s, transport: 'stdio' }))]
      : []),
    ...(transports.includes('http') ? [httpServer.map((s) => ({ ...s, transport: 'http' }))] : []),
  ];
  return fc
    .uniqueArray(fc.tuple(serverName, fc.oneof(...kinds)), {
      minLength: 1,
      maxLength: 4,
      selector: ([name]) => name,
    })
    .map((entries) =>
      entries.map(([name, fields]) => ({ name, providers: [], ...fields }) as McpServer)
    );
}

/** Settings the user keeps in the same file, under keys no adapter manages. */
const userSettings = fc.dictionary(
  word.map((key) => `user_${key}`),
  fc.oneof(text, fc.integer(), fc.boolean(), fc.dictionary(word, text, { maxKeys: 2 })),
  { maxKeys: 4 }
);

function parseFile(path: string, content: string): Record<string, unknown> {
  return path.endsWith('.toml')
    ? (parseTOML(content) as Record<string, unknown>)
    : (JSON.parse(content) as Record<string, unknown>);
}

/** The servers an adapter is expected to read back after writing `servers`. */
function expected(id: string, servers: McpServer[]): McpServer[] {
  return canonical(
    servers.map((server) => ({ ...server, oauth: expectedOauth(id, server.oauth) }))
  );
}

function expectedOauth(id: string, oauth: McpServer['oauth']): McpServer['oauth'] {
  if (oauth === undefined) return undefined;
  if (oauth === false) return OAUTH_FALSE_DROPPED.has(id) ? undefined : false;
  // Prime Agent stores a boolean, so only on or off survives.
  if (id === 'prime-agent') return oauth.enabled === false ? false : {};
  // Bob writes `oauth: false` as `{ enabled: false }`, so exactly that object reads back as false.
  if (id === 'bob' && oauth.enabled === false && Object.keys(oauth).length === 1) return false;
  return oauth;
}

function canonical(servers: Array<{ name: string } & Record<string, unknown>>): McpServer[] {
  return (
    servers
      // A server is enabled unless it says otherwise, so an explicit `enabled: true` is the same.
      .map((server) => {
        const canonicalServer = registrationToMcpServer(server, []);
        return { ...canonicalServer, enabled: canonicalServer.enabled ?? true };
      })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  );
}

/** The file an adapter writes, found by writing one server to an empty filesystem. */
async function configFileOf(id: string): Promise<string> {
  const mcp = pluginRegistry.get(id)!.behavior.mcp!;
  const { fs, store } = memoryFs();
  await mcp.writeServers(fs, [{ name: 'probe', transport: 'stdio', command: 'probe' }]);
  return [...store.keys()][0];
}

/** The user's settings file, in the adapter's format, before Emdash touches it. */
function userFile(path: string, settings: Record<string, unknown>): string {
  if (path.endsWith('.toml')) {
    return Object.entries(settings)
      .map(([key, value]) =>
        typeof value === 'object'
          ? `[${key}]\n${Object.entries(value as Record<string, string>)
              .map(([k, v]) => `${k} = ${JSON.stringify(v)}`)
              .join('\n')}\n`
          : `${key} = ${JSON.stringify(value)}\n`
      )
      .sort((a, b) => Number(a.startsWith('[')) - Number(b.startsWith('[')))
      .join('');
  }
  return `${JSON.stringify(settings, null, 2)}\n`;
}

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await filesUnder(absolute)));
    else files.push(absolute);
  }
  return files;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function findServerMap(value: unknown): Record<string, Record<string, unknown>> | undefined {
  if (!isRecord(value)) return undefined;
  if (isRecord(value.local) && isRecord(value.docs)) {
    return value as Record<string, Record<string, unknown>>;
  }
  for (const child of Object.values(value)) {
    const found = findServerMap(child);
    if (found) return found;
  }
  return undefined;
}

describe('MCP config adapters', () => {
  it('keeps colliding outer keys distinct through AgentConfigRuntime and AgentPluginHost', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'emdash-mcp-runtime-'));
    const scope = createScope({ label: 'mcp-config-key-regression', logger: noopLogger });
    const exec = {
      exec: async () => ({ stdout: '', stderr: '' }),
      execStreaming: async () => ({ exitCode: 0 }),
      dispose: () => {},
    } as unknown as IExecutionContext;
    const host = new AgentPluginHost({
      scope,
      registry: pluginRegistry,
      exec,
      dependencies: {
        resolve: async (id) => ({
          success: true as const,
          data: {
            id,
            command: 'fake-agent',
            path: '/opt/fake-agent',
            realpath: '/opt/fake-agent',
            source: { kind: 'auto' as const },
          },
        }),
      },
      fs: createLocalPluginFs(home),
      env: async () => ({ HOME: home, PATH: '/bin' }),
      homeDir: home,
      platform: 'linux',
    });
    const runtime = new AgentConfigRuntime({
      scope,
      agentHost: host,
      ptySpawner: {
        spawn: () => {
          throw new Error('not used');
        },
      },
      logger: noopLogger,
      platform: 'linux',
    });

    try {
      for (const id of allMcpAdapters) {
        await rm(home, { recursive: true, force: true });
        await mkdir(home, { recursive: true });
        const written = await host.writeMcpServers(id, [
          { name: 'local', transport: 'stdio', command: 'node' },
          {
            name: 'docs',
            transport: 'http',
            type: 'http',
            url: 'https://old.example/mcp',
          },
        ]);
        expect(written.success).toBe(true);
        const configFiles = await filesUnder(home);
        expect(configFiles.length).toBeGreaterThan(0);
        const configPath = configFiles.find((file) => /\.(json|toml)$/.test(file));
        expect(configPath).toBeDefined();
        const original = await readFile(configPath!, 'utf8');
        const parsed = parseFile(configPath!, original);
        const serverMap = findServerMap(parsed);
        expect(serverMap).toBeDefined();
        serverMap!.local.name = 'docs';
        serverMap!.docs.name = '';
        await writeFile(
          configPath!,
          configPath!.endsWith('.toml')
            ? stringifyTOML(parsed as Record<string, unknown>)
            : JSON.stringify(parsed, null, 2) + '\n'
        );

        const listed = await runtime.mcp.refresh();
        const docs = listed.find((server) => server.name === 'docs');
        expect(docs?.providers).toEqual([id]);
        const saved = await runtime.mcp.saveServer({
          ...docs!,
          url: 'https://new.example/mcp',
          providers: [id],
        });
        expect(saved.success).toBe(true);
        const reread = await host.readMcpServers(id);
        expect(reread.success).toBe(true);
        expect(reread.success && reread.data.map((server) => server.name)).toEqual([
          'local',
          'docs',
        ]);
        expect(reread.success && reread.data.find((server) => server.name === 'docs')?.url).toBe(
          'https://new.example/mcp'
        );
      }
    } finally {
      await runtime.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
  it.each(allMcpAdapters)('%s round-trips servers and keeps the rest of the file', async (id) => {
    const plugin = pluginRegistry.get(id)!;
    const capability = plugin.capabilities.mcp;
    if (capability.kind !== 'supported') return;
    const mcp = plugin.behavior.mcp!;
    const path = await configFileOf(id);
    await fc.assert(
      fc.asyncProperty(
        serversFor(capability.supportedTransports),
        userSettings,
        fc.nat(),
        serverName,
        async (servers, settings, pick, absent) => {
          const { fs, store, writes } = memoryFs(
            Object.keys(settings).length ? { [path]: userFile(path, settings) } : {}
          );
          await mcp.writeServers(fs, servers.map(mcpServerToRegistration));
          const written = store.get(path)!;

          expect(canonical(await mcp.readServers(fs))).toEqual(expected(id, servers));
          const parsed = parseFile(path, written);
          for (const [key, value] of Object.entries(settings)) {
            expect(parsed[key]).toEqual(value);
          }

          await mcp.writeServers(fs, servers.map(mcpServerToRegistration));
          expect(store.get(path)).toBe(written);

          // Removing a server that is not configured leaves every file untouched.
          if (!servers.some((server) => server.name === absent)) {
            const before = writes.length;
            await mcp.removeServer(fs, absent);
            expect(writes.length).toBe(before);
          }

          const removed = servers[pick % servers.length];
          await mcp.removeServer(fs, removed.name);
          expect(canonical(await mcp.readServers(fs))).toEqual(
            expected(
              id,
              servers.filter((server) => server.name !== removed.name)
            )
          );
          const afterRemove = parseFile(path, store.get(path)!);
          for (const [key, value] of Object.entries(settings)) {
            expect(afterRemove[key]).toEqual(value);
          }
        }
      )
    );
  });
});
