/**
 * Property tests for the cross-provider MCP manager (`AgentMcpConfigManager`).
 *
 * Laws, for every set of provider config files (same server names across providers with
 * different subsets of fields, plus unparsable files):
 * 1. Merge: every listed server names exactly the providers whose file has it, and it is
 *    runnable (has a command or a url) whenever any of those providers' entries is.
 * 2. Isolation: `saveServer(S)` leaves every other server in every provider's file as it was,
 *    puts S in exactly the selected providers' files, and removes it from the others.
 * 3. Untouched: `saveServer(S)` does not write, create or reformat the file of a provider that
 *    is not selected and does not hold S, even when the adapter cannot parse that file.
 *
 * Guards:
 * - 33871c7258 fix(mcp): prefer runnable server entries (#2641): a provider entry with many
 *   metadata fields but no command/url won the merge, so the listed server could not run.
 */
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import { peek } from '@emdash/wire/state';
import fc from 'fast-check';
import { parse as parseTOML } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  mcpServerToRegistration,
  registrationToMcpServer,
  type McpServer,
} from '#primitives/mcp/api';
import type { PluginFs } from '#primitives/plugin-fs/api';
import {
  codexMcpAdapter,
  opencodeMcpAdapter,
  passthroughMcpAdapter,
} from '#services/agent-plugins/api/plugins/helpers/mcp';
import { createAgentConfigMcpModel } from '../state/live-models';
import { AgentMcpConfigManager } from './mcp';
import type { AgentConfigRuntimeDeps } from './types';

const PROVIDERS = {
  alpha: passthroughMcpAdapter('alpha.json'),
  beta: codexMcpAdapter('beta.toml'),
  gamma: opencodeMcpAdapter('gamma.json', []),
} as const;
type ProviderId = keyof typeof PROVIDERS;
const IDS = Object.keys(PROVIDERS) as ProviderId[];

function memoryFs(): PluginFs & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    read: async (path) => files.get(path) ?? null,
    write: async (path, content) => void files.set(path, content),
    delete: async (path) => void files.delete(path),
    exists: async (path) => files.has(path),
    list: async () => [],
  };
}

function makeManager(fs: PluginFs, model = createAgentConfigMcpModel()) {
  const providers = IDS.map((id) => ({
    metadata: { id },
    capabilities: { mcp: { kind: 'supported' } },
    behavior: { mcp: PROVIDERS[id] },
  }));
  const agentHost = {
    getAll: () => providers,
    get: (id: string) => providers.find((p) => p.metadata.id === id),
    readMcpServers: async (id: ProviderId) => ok(await PROVIDERS[id].readServers(fs)),
    removeMcpServer: async (id: ProviderId, name: string) => {
      await PROVIDERS[id].removeServer(fs, name);
      return ok();
    },
    writeMcpServers: async (
      id: ProviderId,
      regs: Parameters<(typeof PROVIDERS)[ProviderId]['writeServers']>[1]
    ) => {
      await PROVIDERS[id].writeServers(fs, regs);
      return ok();
    },
  };
  const deps = { agentHost, logger: noopLogger } as unknown as AgentConfigRuntimeDeps;
  return new AgentMcpConfigManager(deps, model);
}

const name = fc.constantFrom('a', 'b', 'c');
const text = fc.string({ unit: 'grapheme', minLength: 1, maxLength: 6 });
const strings = fc.dictionary(text, text, { minKeys: 1, maxKeys: 2, noNullPrototype: true });

/** A stdio entry with any subset of fields: possibly not runnable, possibly metadata-rich. */
const entry = (n: string): fc.Arbitrary<McpServer> =>
  fc.record(
    {
      name: fc.constant(n),
      transport: fc.constant('stdio' as const),
      command: text,
      args: fc.array(text, { minLength: 1, maxLength: 2 }),
      env: strings,
      cwd: text,
      timeout: fc.nat(1000),
      enabled: fc.constant(false),
      providers: fc.constant([]),
    },
    { requiredKeys: ['name', 'transport', 'providers'] }
  );

const providerFiles = fc.record(
  Object.fromEntries(
    IDS.map((id) => [
      id,
      fc.uniqueArray(name, { maxLength: 3 }).chain((ns) => fc.tuple(...ns.map(entry))),
    ])
  ) as Record<ProviderId, fc.Arbitrary<McpServer[]>>
);

async function seed(files: Record<ProviderId, McpServer[]>) {
  const fs = memoryFs();
  for (const id of IDS)
    await PROVIDERS[id].writeServers(fs, files[id].map(mcpServerToRegistration));
  return fs;
}

async function canonicalById(fs: PluginFs) {
  const out = {} as Record<ProviderId, Map<string, McpServer>>;
  for (const id of IDS) {
    const regs = await PROVIDERS[id].readServers(fs);
    out[id] = new Map(regs.map((reg) => [reg.name, registrationToMcpServer(reg, [])]));
  }
  return out;
}

const FILES: Record<ProviderId, { path: string; key: string; format: 'json' | 'toml' }> = {
  alpha: { path: 'alpha.json', key: 'mcpServers', format: 'json' },
  beta: { path: 'beta.toml', key: 'mcp_servers', format: 'toml' },
  gamma: { path: 'gamma.json', key: 'mcp', format: 'json' },
};

function defined(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined));
}

/**
 * How each provider stores a stdio server, written out here from the provider's documented
 * format (not by calling the adapter):
 * - alpha (passthrough, `mcpServers` JSON): every field but `name`, `transport` included.
 * - beta (Codex, `mcp_servers` TOML): every field but `name` and `transport`.
 * - gamma (OpenCode, `mcp` JSON): `type: "local"`, `command` as one array of the command and its
 *   arguments, `env` stored as `environment`, `enabled` always written, `cwd`/`timeout` as is.
 */
function expectedNative(id: ProviderId, s: McpServer): Record<string, unknown> {
  const { name: _n, providers: _p, ...fields } = s;
  if (id === 'alpha') return defined(fields);
  if (id === 'beta') {
    const { transport: _t, ...rest } = fields;
    return defined(rest);
  }
  return defined({
    type: 'local',
    command: [s.command, ...(s.args ?? [])],
    enabled: s.enabled ?? true,
    environment: s.env,
    cwd: s.cwd,
    timeout: s.timeout,
  });
}

function storedNative(fs: { files: Map<string, string> }, id: ProviderId, name: string): unknown {
  const { path, key, format } = FILES[id];
  const content = fs.files.get(path);
  if (!content) return undefined;
  const parsed = (format === 'json' ? JSON.parse(content) : parseTOML(content)) as Record<
    string,
    Record<string, unknown>
  >;
  return parsed[key]?.[name];
}

describe('AgentMcpConfigManager', () => {
  it('lists each server with its providers and a runnable entry whenever one exists', async () => {
    await fc.assert(
      fc.asyncProperty(providerFiles, async (files) => {
        const fs = await seed(files);
        const listed = await makeManager(fs).refresh();
        // Holders and runnability come from the generated files, not from reading them back.
        for (const server of listed) {
          const holders = IDS.filter((id) => files[id].some((e) => e.name === server.name));
          expect([...server.providers].sort()).toEqual(holders);
          const runnable = holders.some((id) => {
            const e = files[id].find((candidate) => candidate.name === server.name)!;
            return Boolean(e.command || e.url);
          });
          if (runnable) expect(Boolean(server.command || server.url)).toBe(true);
        }
        const names = [...new Set(IDS.flatMap((id) => files[id].map((e) => e.name)))].sort();
        expect(listed.map((s) => s.name).sort()).toEqual(names);
      })
    );
  });

  it('saving one server changes no other server in any provider file', async () => {
    await fc.assert(
      fc.asyncProperty(
        providerFiles,
        name.chain((n) => entry(n)).filter((s) => Boolean(s.command)),
        fc.subarray(IDS, { minLength: 1 }),
        async (files, server, selected) => {
          const fs = await seed(files);
          const before = await canonicalById(fs);
          const result = await makeManager(fs).saveServer({ ...server, providers: selected });
          expect(result.success).toBe(true);
          const after = await canonicalById(fs);
          for (const id of IDS) {
            for (const [n, value] of before[id]) {
              if (n !== server.name) expect(after[id].get(n)).toEqual(value);
            }
            expect(after[id].has(server.name)).toBe(selected.includes(id));
            // The saved entry is the generated server in that provider's format, not an old or
            // empty entry under the same name.
            if (selected.includes(id)) {
              expect(storedNative(fs, id, server.name)).toEqual(expectedNative(id, server));
            }
            expect(after[id].size).toBe(
              before[id].size -
                (before[id].has(server.name) ? 1 : 0) +
                (selected.includes(id) ? 1 : 0)
            );
          }
        }
      )
    );
  });

  it('publishes the remaining providers when a removal fails partway through', async () => {
    const fs = memoryFs();
    const model = createAgentConfigMcpModel();
    const manager = makeManager(fs, model);
    await manager.saveServer({ name: 'docs', transport: 'stdio', command: 'npx', providers: IDS });
    expect(peek(model.states.list)[0]?.providers).toEqual(IDS);

    const write = fs.write;
    fs.write = async (path, content) => {
      if (path === 'beta.toml') throw new Error('cannot remove from beta');
      return write(path, content);
    };

    await expect(manager.removeServer('docs')).resolves.toEqual({
      success: false,
      error: { type: 'io', message: 'cannot remove from beta' },
    });
    expect(storedNative(fs, 'alpha', 'docs')).toBeUndefined();
    expect(storedNative(fs, 'beta', 'docs')).toBeDefined();
    expect(storedNative(fs, 'gamma', 'docs')).toBeDefined();
    expect(peek(model.states.list)[0]?.providers).toEqual(['beta', 'gamma']);
  });

  it('preserves the removal error when refreshing the provider list also fails', async () => {
    const fs = memoryFs();
    const manager = makeManager(fs);
    let reads = 0;
    fs.read = async () => {
      throw new Error(++reads === 1 ? 'removal failed' : 'refresh failed');
    };

    await expect(manager.removeServer('docs')).resolves.toEqual({
      success: false,
      error: { type: 'io', message: 'removal failed' },
    });
    expect(reads).toBe(2);
  });

  it('leaves the files of unselected providers without the server untouched', async () => {
    const fs = memoryFs();
    const codexToml = '# my codex settings\nmodel = "o3" # preferred\n';
    const opencodeJsonc = '{\n  // c\n  "mcp": {}\n}\n';
    fs.files.set('beta.toml', codexToml);
    fs.files.set('gamma.json', opencodeJsonc);

    const result = await makeManager(fs).saveServer({
      name: 'docs',
      transport: 'stdio',
      command: 'npx',
      providers: ['alpha'],
    });

    expect(result).toEqual({ success: true, data: undefined });
    expect(fs.files.get('beta.toml')).toBe(codexToml);
    expect(fs.files.get('gamma.json')).toBe(opencodeJsonc);
    expect(storedNative(fs, 'alpha', 'docs')).toEqual({ transport: 'stdio', command: 'npx' });
  });

  it('creates no config file for an unselected provider', async () => {
    const fs = memoryFs();

    const result = await makeManager(fs).saveServer({
      name: 'docs',
      transport: 'stdio',
      command: 'npx',
      providers: ['alpha'],
    });

    expect(result.success).toBe(true);
    expect([...fs.files.keys()]).toEqual(['alpha.json']);
  });
});
