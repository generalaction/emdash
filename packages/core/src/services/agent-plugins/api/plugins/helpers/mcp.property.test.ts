/**
 * Property tests for the per-provider MCP config adapters.
 *
 * Laws, for every adapter exported by `./mcp`:
 * 1. Round trip: for every list of canonical servers with distinct names, writing them and
 *    reading them back gives the same canonical servers (`registrationToMcpServer`).
 * 2. Isolation: for every existing config file and every server S, saving S the way
 *    `AgentMcpConfigManager.saveServer` does (read, replace or append S, write) leaves every
 *    other server's canonical value and every top-level key that is not the servers key as
 *    they were.
 * 3. No clobbering: for every config file that does not parse, `writeServers` leaves the file
 *    byte-identical.
 *
 * Guards:
 * - caedbb6274 fix(mcp): preserve env in Cursor adapter (HTTP servers lost `env`).
 * - 303716e20f fix(mcp): preserve env field in Gemini and OpenCode forward adapters.
 * - 701765674f fix(opencode): preserve MCP config fields (OpenCode dropped timeout, cwd, oauth).
 * - bd7db0fb97 fix(opencode): preserve config when updating MCP (an unparsable config was
 *   replaced by the servers object, losing the rest of the user's config).
 * - b1f347b805 fix(mcp): keep Qwen HTTP server settings when saving MCP config (Gemini and Qwen
 *   HTTP servers lost `timeout`, `oauth` and `enabled`).
 */
import fc from 'fast-check';
import { parse as parseTOML } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  mcpServerToRegistration,
  registrationToMcpServer,
  type McpServer,
} from '#primitives/mcp/api';
import type { PluginFs } from '#primitives/plugin-fs/api';
import * as adapters from './mcp';

// The time limit follows agents/workflows/testing.md.
const timeoutMs = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

const CONFIG_PATH = 'cfg/mcp-config';

type Adapter = ReturnType<typeof adapters.createMcpAdapter>;

const ADAPTERS: Array<{ id: string; adapter: Adapter; format: 'json' | 'toml'; key: string }> = [
  {
    id: 'passthrough',
    adapter: adapters.passthroughMcpAdapter(CONFIG_PATH),
    format: 'json',
    key: 'mcpServers',
  },
  {
    id: 'cursor',
    adapter: adapters.cursorMcpAdapter(CONFIG_PATH),
    format: 'json',
    key: 'mcpServers',
  },
  { id: 'bob', adapter: adapters.bobMcpAdapter(CONFIG_PATH), format: 'json', key: 'mcpServers' },
  {
    id: 'codex',
    adapter: adapters.codexMcpAdapter(CONFIG_PATH),
    format: 'toml',
    key: 'mcp_servers',
  },
  { id: 'grok', adapter: adapters.grokMcpAdapter(CONFIG_PATH), format: 'toml', key: 'mcp_servers' },
  {
    id: 'gemini',
    adapter: adapters.geminiMcpAdapter(CONFIG_PATH),
    format: 'json',
    key: 'mcpServers',
  },
  { id: 'qwen', adapter: adapters.qwenMcpAdapter(CONFIG_PATH), format: 'json', key: 'mcpServers' },
  {
    id: 'opencode',
    adapter: adapters.opencodeMcpAdapter(CONFIG_PATH, []),
    format: 'json',
    key: 'mcp',
  },
  {
    id: 'mimocode',
    adapter: adapters.mimocodeMcpAdapter(CONFIG_PATH, []),
    format: 'json',
    key: 'mcp',
  },
  {
    id: 'copilot',
    adapter: adapters.copilotMcpAdapter(CONFIG_PATH, []),
    format: 'json',
    key: 'mcpServers',
  },
  {
    id: 'droid',
    adapter: adapters.droidMcpAdapter(CONFIG_PATH, []),
    format: 'json',
    key: 'mcpServers',
  },
  {
    id: 'amp',
    adapter: adapters.ampMcpAdapter(CONFIG_PATH, []),
    format: 'json',
    key: 'amp.mcpServers',
  },
  { id: 'crush', adapter: adapters.crushMcpAdapter(CONFIG_PATH), format: 'json', key: 'mcp' },
];

/** HTTP-server fields an adapter does not keep. Bob: its HTTP shape has no `env`, by design. */
const HTTP_DROPPED: Record<string, Array<keyof McpServer>> = {
  bob: ['env'],
};

/** Adapters whose agents reject `oauth: false`, so they leave the opt-out out. */
const OAUTH_FALSE_DROPPED = new Set(['passthrough', 'codex', 'droid']);

function droppedFields(id: string, s: McpServer): Array<keyof McpServer> {
  if (s.transport !== 'http') return [];
  const dropped = [...(HTTP_DROPPED[id] ?? [])];
  if (s.oauth === false && OAUTH_FALSE_DROPPED.has(id)) dropped.push('oauth');
  return dropped;
}

function memoryFs(initial: Record<string, string> = {}): PluginFs & { files: Map<string, string> } {
  const files = new Map(Object.entries(initial));
  return {
    files,
    read: async (path) => files.get(path) ?? null,
    write: async (path, content) => {
      files.set(path, content);
    },
    delete: async (path) => {
      files.delete(path);
    },
    exists: async (path) => files.has(path),
    list: async () => [],
  };
}

// Any text a user can type: spaces, quotes, backslashes, newlines and non-ASCII included.
const text = fc.string({ unit: 'grapheme', maxLength: 12 });
const nonEmptyText = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 12 });
// Names accepted by `AgentMcpConfigManager.saveServer`.
const serverName = fc.stringMatching(/^[\w\-._]{1,10}$/);
// The Accept value the Gemini/OpenCode adapters inject is stripped on read by design.
const headerKey = nonEmptyText.filter((key) => key !== 'Accept');
const stringRecord = (key: fc.Arbitrary<string>) =>
  fc.dictionary(key, text, { maxKeys: 3, noNullPrototype: true });
const timeout = fc.integer({ min: 0, max: 600_000 });

const stdioServer = (name: string): fc.Arbitrary<McpServer> =>
  fc.record(
    {
      name: fc.constant(name),
      transport: fc.constant('stdio' as const),
      command: nonEmptyText,
      args: fc.array(text, { minLength: 1, maxLength: 4 }),
      env: stringRecord(nonEmptyText).filter((env) => Object.keys(env).length > 0),
      cwd: nonEmptyText,
      timeout,
      enabled: fc.boolean(),
      providers: fc.constant([]),
    },
    { requiredKeys: ['name', 'transport', 'command', 'providers'] }
  );

const httpServer = (name: string): fc.Arbitrary<McpServer> =>
  fc.record(
    {
      name: fc.constant(name),
      transport: fc.constant('http' as const),
      url: fc.webUrl(),
      headers: stringRecord(headerKey).filter((headers) => Object.keys(headers).length > 0),
      env: stringRecord(nonEmptyText).filter((env) => Object.keys(env).length > 0),
      oauth: fc.oneof(
        fc.constant(false as const),
        fc.dictionary(nonEmptyText, text, { minKeys: 1, maxKeys: 2, noNullPrototype: true })
      ),
      timeout,
      enabled: fc.boolean(),
      providers: fc.constant([]),
    },
    { requiredKeys: ['name', 'transport', 'url', 'providers'] }
  );

const server = (name: string) => fc.oneof(stdioServer(name), httpServer(name));

const serverList = fc
  .uniqueArray(serverName, { minLength: 0, maxLength: 4 })
  .chain((names) => fc.tuple(...names.map(server)));

/** The canonical value of a server: what the Emdash UI shows after a read. */
function canonical(s: McpServer, dropped: Array<keyof McpServer> = []): Record<string, unknown> {
  const value: Record<string, unknown> = { ...s, providers: [] };
  for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key];
  if (value.enabled === true) delete value.enabled; // absent and true both mean enabled
  // Bob spells "OAuth off" as `{ enabled: false }` (see bobMcpAdapter); both mean the same.
  const oauth = value.oauth as Record<string, unknown> | false | undefined;
  if (oauth && Object.keys(oauth).length === 1 && oauth.enabled === false) value.oauth = false;
  for (const key of dropped) delete value[key];
  return value;
}

async function readCanonical(adapter: Adapter, fs: PluginFs) {
  const regs = await adapter.readServers(fs);
  return new Map(regs.map((reg) => [reg.name, registrationToMcpServer(reg, [])]));
}

function parseFile(format: 'json' | 'toml', content: string): Record<string, unknown> {
  return format === 'json'
    ? (JSON.parse(content) as Record<string, unknown>)
    : (parseTOML(content) as Record<string, unknown>);
}

// Top-level keys a user's config may hold besides the servers.
const otherTopLevel = fc.dictionary(
  fc
    .stringMatching(/^[a-z][a-zA-Z_]{0,8}$/)
    .filter((key) => !['mcp', 'mcpServers', 'mcp_servers', 'amp'].includes(key)),
  fc.oneof(text, fc.integer(), fc.boolean(), fc.array(text, { maxLength: 2 })),
  { maxKeys: 3, noNullPrototype: true }
);

describe.each(ADAPTERS)('MCP adapter $id', ({ id, adapter, format, key }) => {
  it(
    'round-trips every canonical server list',
    async () => {
      await fc.assert(
        fc.asyncProperty(serverList, async (servers) => {
          const fs = memoryFs();
          await adapter.writeServers(fs, servers.map(mcpServerToRegistration));
          const back = await readCanonical(adapter, fs);
          expect([...back.keys()].sort()).toEqual(servers.map((s) => s.name).sort());
          for (const s of servers) {
            const dropped = droppedFields(id, s);
            expect(canonical(back.get(s.name)!, dropped)).toEqual(canonical(s, dropped));
          }
        }),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );

  it(
    'saving one server leaves the other servers and the rest of the file unchanged',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          serverList,
          otherTopLevel,
          serverName.chain((name) => server(name)),
          async (existing, rest, saved) => {
            const fs = memoryFs();
            // Seed a file that also holds the user's own settings.
            await fs.write(
              CONFIG_PATH,
              format === 'json' ? JSON.stringify(rest) : (await import('smol-toml')).stringify(rest)
            );
            await adapter.writeServers(fs, existing.map(mcpServerToRegistration));

            // AgentMcpConfigManager.saveServer: read, replace or append, write.
            const regs = await adapter.readServers(fs);
            const next = mcpServerToRegistration(saved);
            const index = regs.findIndex((reg) => reg.name === saved.name);
            if (index >= 0) regs[index] = next;
            else regs.push(next);
            await adapter.writeServers(fs, regs);

            // Expected values come from the generated servers, not from a read by the adapter.
            const after = await readCanonical(adapter, fs);
            const expected = [...existing.filter((e) => e.name !== saved.name), saved];
            expect([...after.keys()].sort()).toEqual(expected.map((e) => e.name).sort());
            for (const e of expected) {
              const dropped = droppedFields(id, e);
              expect(canonical(after.get(e.name)!, dropped)).toEqual(canonical(e, dropped));
            }
            const parsed = parseFile(format, fs.files.get(CONFIG_PATH)!);
            for (const [k, v] of Object.entries(rest)) {
              if (k === key) continue;
              expect(parsed[k]).toEqual(v);
            }
          }
        ),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );

  it(
    'never overwrites a config file it cannot parse',
    async () => {
      const unparsable = fc.oneof(
        fc.constant('{ "mcp": { // a comment\n } }'),
        fc.constant('{"theme": "dark",'),
        fc.constant('[mcp_servers\nbroken'),
        text.map((t) => `{${t}`)
      );
      await fc.assert(
        fc.asyncProperty(unparsable, serverList, async (content, servers) => {
          let parses = true;
          try {
            parseFile(format, content);
          } catch {
            parses = false;
          }
          fc.pre(!parses);
          const fs = memoryFs({ [CONFIG_PATH]: content });
          await adapter.writeServers(fs, servers.map(mcpServerToRegistration)).catch(() => {});
          expect(fs.files.get(CONFIG_PATH)).toBe(content);
        }),
        { interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );
});
