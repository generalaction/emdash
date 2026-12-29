import { parse as parseTOML, stringify as stringifyTOML } from 'smol-toml';
import { afterEach, describe, expect, it } from 'vitest';
import {
  mcpServerToRegistration,
  registrationToMcpServer,
  type McpServerRegistration,
} from '#primitives/mcp/api';
import {
  ampMcpAdapter,
  bobMcpAdapter,
  codexMcpAdapter,
  copilotMcpAdapter,
  createMcpAdapter,
  crushMcpAdapter,
  cursorMcpAdapter,
  droidMcpAdapter,
  grokMcpAdapter,
  mimocodeMcpAdapter,
  opencodeMcpAdapter,
  passthroughMcpAdapter,
  qwenMcpAdapter,
} from './mcp';
import { memoryFs } from './test-support';

function jsonFile(data: unknown): string {
  return JSON.stringify(data, null, 2) + '\n';
}

// ── createMcpAdapter (single path) ──────────────────────────────────────────

describe('createMcpAdapter name precedence', () => {
  it('uses the outer config key when a custom fromNative spreads raw after name', async () => {
    const adapter = createMcpAdapter({
      configPath: '.test/mcp.json',
      format: 'json',
      serversKey: 'mcpServers',
      toNative: (server) => {
        const { name: _name, ...rest } = server;
        return rest;
      },
      fromNative: (name, raw) => ({ name, ...raw }),
    });
    const fs = memoryFs({
      '.test/mcp.json': jsonFile({
        mcpServers: { local: { name: 'docs', command: 'node' }, docs: { url: 'old' } },
      }),
    });

    await expect(adapter.readServers(fs)).resolves.toEqual([
      { name: 'local', command: 'node' },
      { name: 'docs', url: 'old' },
    ]);
  });
});

describe('qwenMcpAdapter defaults', () => {
  it('reads the Qwen settings path by default', async () => {
    const fs = memoryFs({
      '.qwen/settings.json': jsonFile({ mcpServers: { docs: { command: 'node' } } }),
      '.gemini/settings.json': jsonFile({ mcpServers: { wrong: { command: 'gemini' } } }),
    });

    await expect(qwenMcpAdapter().readServers(fs)).resolves.toEqual([
      { name: 'docs', command: 'node' },
    ]);
  });
});

describe('createMcpAdapter (single path)', () => {
  const adapter = passthroughMcpAdapter('.test/mcp.json');

  it('readServers returns [] when file does not exist', async () => {
    const fs = memoryFs();
    expect(await adapter.readServers(fs)).toEqual([]);
  });

  it('readServers parses existing servers', async () => {
    const fs = memoryFs({
      '.test/mcp.json': jsonFile({ mcpServers: { s1: { command: 'npx' } } }),
    });
    const result = await adapter.readServers(fs);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('s1');
    expect(result[0].command).toBe('npx');
  });

  it.each([
    ['an array at the root', '[{"theme":"dark"}]'],
    ['an array of servers', '{"mcpServers":[{"command":"keep"}]}'],
    ['a string instead of a server map', '{"mcpServers":"keep"}'],
  ])('refuses to overwrite a config with %s', async (_, content) => {
    const fs = memoryFs({ '.test/mcp.json': content });

    expect(await adapter.readServers(fs)).toEqual([]);
    await expect(adapter.writeServers(fs, [{ name: 'docs', command: 'node' }])).rejects.toThrow(
      /expected an object/i
    );
    expect(await fs.read('.test/mcp.json')).toBe(content);
  });

  it('lists valid siblings but refuses to replace a map containing a malformed entry', async () => {
    const cursor = cursorMcpAdapter('.test/mcp.json');
    const content = jsonFile({ mcpServers: { broken: null, keep: { command: 'node' } } });
    const fs = memoryFs({ '.test/mcp.json': content });

    const servers = await cursor.readServers(fs);
    expect(servers).toEqual([{ name: 'keep', command: 'node' }]);
    await expect(
      cursor.writeServers(fs, [...servers, { name: 'new', command: 'npx' }])
    ).rejects.toThrow(/expected an object/i);
    expect(await fs.read('.test/mcp.json')).toBe(content);
  });

  it.each(['["keep"]', '1979-05-27'])(
    'refuses to overwrite a non-table TOML server entry (%s)',
    async (value) => {
      const codex = codexMcpAdapter('.test/config.toml');
      const content = `[mcp_servers]\nbroken = ${value}\n`;
      const fs = memoryFs({ '.test/config.toml': content });

      await expect(codex.writeServers(fs, [{ name: 'new', command: 'node' }])).rejects.toThrow(
        /expected an object/i
      );
      expect(await fs.read('.test/config.toml')).toBe(content);
    }
  );

  it('preserves an array in the middle of a server key path', async () => {
    const nested = createMcpAdapter({
      configPath: '.test/mcp.json',
      format: 'json',
      serversKey: 'settings.mcpServers',
      toNative: ({ name: _name, ...rest }) => rest,
      fromNative: (name, raw) => ({ name, ...raw }),
    });
    const content = '{"settings":["keep"]}';
    const fs = memoryFs({ '.test/mcp.json': content });

    await expect(nested.writeServers(fs, [{ name: 'docs', command: 'node' }])).rejects.toThrow(
      /expected an object/i
    );
    expect(await fs.read('.test/mcp.json')).toBe(content);
  });

  it('writeServers preserves unrelated top-level keys', async () => {
    const fs = memoryFs({
      '.test/mcp.json': jsonFile({ mcpServers: {}, otherKey: 'preserved' }),
    });
    await adapter.writeServers(fs, [{ name: 'new', command: 'x' }]);
    const raw = await fs.read('.test/mcp.json');
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    expect(parsed.otherKey).toBe('preserved');
    expect((parsed.mcpServers as Record<string, unknown>).new).toBeDefined();
  });

  it('passes the current native entry to provider serializers', async () => {
    const preservingAdapter = createMcpAdapter({
      configPath: '.test/mcp.json',
      format: 'json',
      serversKey: 'mcpServers',
      toNative(server, current) {
        return { ...current, command: server.command };
      },
      fromNative(name, raw) {
        return { name, ...raw };
      },
    });
    const fs = memoryFs({
      '.test/mcp.json': jsonFile({
        mcpServers: { existing: { command: 'old', providerOnly: 'preserved' } },
      }),
    });

    await preservingAdapter.writeServers(fs, [{ name: 'existing', command: 'new' }]);

    expect(JSON.parse((await fs.read('.test/mcp.json'))!)).toEqual({
      mcpServers: { existing: { command: 'new', providerOnly: 'preserved' } },
    });
  });

  it('removeServer removes only the named server', async () => {
    const fs = memoryFs({
      '.test/mcp.json': jsonFile({
        mcpServers: { keep: { command: 'x' }, gone: { command: 'y' } },
      }),
    });
    await adapter.removeServer(fs, 'gone');
    const result = await adapter.readServers(fs);
    expect(result.map((r) => r.name)).toEqual(['keep']);
  });
});

describe('built-in adapters preserve outer server keys', () => {
  const cases = [
    ['passthrough', passthroughMcpAdapter('passthrough.json'), 'json', 'mcpServers'],
    ['cursor', cursorMcpAdapter('cursor.json'), 'json', 'mcpServers'],
    ['bob', bobMcpAdapter('bob.json'), 'json', 'mcpServers'],
    ['codex', codexMcpAdapter('codex.toml'), 'toml', 'mcp_servers'],
    ['grok', grokMcpAdapter('grok.toml'), 'toml', 'mcp_servers'],
    ['opencode', opencodeMcpAdapter('opencode.json', []), 'json', 'mcp'],
    ['copilot', copilotMcpAdapter('copilot.json', []), 'json', 'mcpServers'],
    ['amp', ampMcpAdapter('amp.json', []), 'json', 'amp.mcpServers'],
    ['crush', crushMcpAdapter('crush.json'), 'json', 'mcp'],
  ] as const;

  it.each(cases)(
    '%s keeps colliding native name values separate',
    async (_id, adapter, format, key) => {
      const native = {
        local: { command: 'node', name: 'docs' },
        docs: { url: 'https://old.example/mcp', name: '' },
        empty: { command: 'node-empty', name: 123 },
        numeric: { command: 'node-numeric', name: 'docs' },
      } as Record<string, Record<string, unknown>>;
      if (_id === 'opencode') {
        native.local = { type: 'local', command: ['node'], name: 'docs' };
        native.docs = { type: 'remote', url: 'https://old.example/mcp', name: '' };
      } else if (_id === 'codex' || _id === 'grok') {
        native.docs = { url: 'https://old.example/mcp', name: '' };
      }
      const parsed = { [key]: native };
      const content = format === 'json' ? jsonFile(parsed) : stringifyTOML(parsed);
      const fs = memoryFs({ [`${_id}.${format === 'json' ? 'json' : 'toml'}`]: content });

      const servers = await adapter.readServers(fs);
      expect(servers.map((server) => server.name)).toEqual(['local', 'docs', 'empty', 'numeric']);
      const edited = servers.map((server) =>
        server.name === 'docs' ? { ...server, url: 'https://new.example/mcp' } : server
      );
      await adapter.writeServers(fs, edited);
      const reread = await adapter.readServers(fs);
      expect(reread.map((server) => server.name)).toEqual(['local', 'docs', 'empty', 'numeric']);
      expect(reread.find((server) => server.name === 'docs')?.url).toBe('https://new.example/mcp');
      if (_id === 'bob') {
        const output = JSON.parse((await fs.read('bob.json'))!) as Record<string, unknown>;
        expect((output.mcpServers as Record<string, Record<string, unknown>>).local.name).toBe(
          'docs'
        );
      }
    }
  );
});

// ── legacyReadPaths: merge semantics ────────────────────────────────────────

describe('createMcpAdapter with legacyReadPaths', () => {
  const adapter = passthroughMcpAdapter('.canonical/mcp.json', ['.legacy/mcp.json']);

  it('readServers returns servers from both paths', async () => {
    const fs = memoryFs({
      '.canonical/mcp.json': jsonFile({ mcpServers: { canonical: { command: 'c' } } }),
      '.legacy/mcp.json': jsonFile({ mcpServers: { legacy: { command: 'l' } } }),
    });
    const result = await adapter.readServers(fs);
    const names = result.map((r) => r.name).sort();
    expect(names).toEqual(['canonical', 'legacy']);
  });

  it('canonical path wins when name conflicts with legacy', async () => {
    const fs = memoryFs({
      '.canonical/mcp.json': jsonFile({ mcpServers: { shared: { command: 'canonical-cmd' } } }),
      '.legacy/mcp.json': jsonFile({ mcpServers: { shared: { command: 'legacy-cmd' } } }),
    });
    const result = await adapter.readServers(fs);
    expect(result).toHaveLength(1);
    expect(result[0].command).toBe('canonical-cmd');
  });

  it('writeServers writes only the canonical path', async () => {
    const fs = memoryFs({
      '.legacy/mcp.json': jsonFile({ mcpServers: { old: { command: 'l' } } }),
    });
    await adapter.writeServers(fs, [{ name: 'new', command: 'c' }]);
    expect(await fs.read('.canonical/mcp.json')).not.toBeNull();
    // Legacy file unchanged
    const legacy = JSON.parse((await fs.read('.legacy/mcp.json'))!) as Record<string, unknown>;
    expect((legacy.mcpServers as Record<string, unknown>).old).toBeDefined();
  });

  it('removeServer removes from canonical and all legacy paths', async () => {
    const fs = memoryFs({
      '.canonical/mcp.json': jsonFile({
        mcpServers: { gone: { command: 'c' }, keep: { command: 'k' } },
      }),
      '.legacy/mcp.json': jsonFile({ mcpServers: { gone: { command: 'l' } } }),
    });
    await adapter.removeServer(fs, 'gone');
    const canonical = await adapter.readServers(fs);
    expect(canonical.map((r) => r.name)).toEqual(['keep']);
    const legacyContent = await fs.read('.legacy/mcp.json');
    const legacyParsed = JSON.parse(legacyContent!) as Record<string, unknown>;
    expect((legacyParsed.mcpServers as Record<string, unknown>).gone).toBeUndefined();
  });

  it.each(['.canonical/mcp.json', '.legacy/mcp.json'])(
    'reports a failed write when removing a server from %s',
    async (path) => {
      const content = jsonFile({ mcpServers: { docs: { command: 'docs' } } });
      const fs = memoryFs({ [path]: content });
      const failure = new Error('read-only filesystem');
      fs.write = async () => {
        throw failure;
      };

      await expect(adapter.removeServer(fs, 'docs')).rejects.toBe(failure);
      expect(await fs.read(path)).toBe(content);
    }
  );

  it('still skips malformed legacy data when removing a server', async () => {
    const fs = memoryFs({
      '.canonical/mcp.json': jsonFile({ mcpServers: { docs: { command: 'docs' } } }),
      '.legacy/mcp.json': '{',
    });

    await adapter.removeServer(fs, 'docs');

    expect(await adapter.readServers(fs)).toEqual([]);
    expect(await fs.read('.legacy/mcp.json')).toBe('{');
  });

  it('removeServer is a no-op if server does not exist in either path', async () => {
    const fs = memoryFs({
      '.canonical/mcp.json': jsonFile({ mcpServers: { keep: { command: 'k' } } }),
    });
    await expect(adapter.removeServer(fs, 'missing')).resolves.not.toThrow();
    const result = await adapter.readServers(fs);
    expect(result).toHaveLength(1);
  });

  it('handles missing canonical file gracefully on read', async () => {
    const fs = memoryFs({
      '.legacy/mcp.json': jsonFile({ mcpServers: { s: { command: 'x' } } }),
    });
    const result = await adapter.readServers(fs);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('s');
  });

  it('handles malformed legacy file gracefully (ignores it)', async () => {
    const fs = memoryFs({
      '.canonical/mcp.json': jsonFile({ mcpServers: { good: { command: 'c' } } }),
      '.legacy/mcp.json': 'not valid json { }{{',
    });
    const result = await adapter.readServers(fs);
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('good');
  });
});

// ── Multi-legacy paths ───────────────────────────────────────────────────────

describe('createMcpAdapter with multiple legacyReadPaths', () => {
  const adapter = createMcpAdapter({
    configPath: '.canon/mcp.json',
    legacyReadPaths: ['.legacy1/mcp.json', '.legacy2/mcp.json'],
    format: 'json',
    serversKey: 'mcpServers',
    toNative(s) {
      const { name: _n, ...r } = s;
      return r as Record<string, unknown>;
    },
    fromNative(name, raw) {
      return { name, ...raw };
    },
  });

  it('reads servers from all three paths', async () => {
    const fs = memoryFs({
      '.canon/mcp.json': jsonFile({ mcpServers: { a: { command: 'a' } } }),
      '.legacy1/mcp.json': jsonFile({ mcpServers: { b: { command: 'b' } } }),
      '.legacy2/mcp.json': jsonFile({ mcpServers: { c: { command: 'c' } } }),
    });
    const result = await adapter.readServers(fs);
    expect(result.map((r) => r.name).sort()).toEqual(['a', 'b', 'c']);
  });

  it('removes from all paths', async () => {
    const fs = memoryFs({
      '.canon/mcp.json': jsonFile({ mcpServers: { gone: { command: 'a' } } }),
      '.legacy1/mcp.json': jsonFile({ mcpServers: { gone: { command: 'b' } } }),
      '.legacy2/mcp.json': jsonFile({ mcpServers: { gone: { command: 'c' } } }),
    });
    await adapter.removeServer(fs, 'gone');
    for (const path of ['.canon/mcp.json', '.legacy1/mcp.json', '.legacy2/mcp.json']) {
      const content = await fs.read(path);
      if (!content) continue;
      const parsed = JSON.parse(content) as Record<string, unknown>;
      expect((parsed.mcpServers as Record<string, unknown>).gone).toBeUndefined();
    }
  });
});

// ── Passthrough adapter ─────────────────────────────────────────────────────

describe('passthroughMcpAdapter', () => {
  it('leaves out an oauth: false opt-out, which Claude rejects', async () => {
    const adapter = passthroughMcpAdapter('.claude.json');
    const fs = memoryFs();

    await adapter.writeServers(fs, [
      { name: 'docs', type: 'http', url: 'https://example.com/mcp', oauth: false },
    ]);

    const parsed = JSON.parse((await fs.read('.claude.json'))!) as Record<string, unknown>;
    expect(parsed.mcpServers).toEqual({ docs: { type: 'http', url: 'https://example.com/mcp' } });
  });
});

// ── Droid adapter ───────────────────────────────────────────────────────────

describe('droidMcpAdapter', () => {
  const adapter = droidMcpAdapter();

  it('writes Factory MCP config to the documented path', async () => {
    const fs = memoryFs();

    await adapter.writeServers(fs, [{ name: 'filesystem', command: 'npx' }]);

    const raw = await fs.read('.factory/mcp.json');
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    expect(parsed.mcpServers).toEqual({ filesystem: { command: 'npx' } });
    expect(await fs.read('.droid/settings.json')).toBeNull();
  });

  it('reads legacy Droid and Factory config paths', async () => {
    const fs = memoryFs({
      '.droid/settings.json': jsonFile({ mcpServers: { droidLegacy: { command: 'd' } } }),
      '.factory/config.json': jsonFile({ mcpServers: { factoryLegacy: { command: 'f' } } }),
    });

    const result = await adapter.readServers(fs);

    expect(result.map((server) => server.name).sort()).toEqual(['droidLegacy', 'factoryLegacy']);
  });
});

// ── Bob adapter ─────────────────────────────────────────────────────────────

describe('bobMcpAdapter', () => {
  const adapter = bobMcpAdapter();

  it('writes servers the way `bob mcp add` does', async () => {
    const fs = memoryFs();

    await adapter.writeServers(fs, [
      {
        name: 'playwright',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp'],
        env: { BROWSER: 'chromium' },
        cwd: '/work',
        enabled: false,
      },
      {
        name: 'docs',
        transport: 'http',
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer token' },
        timeout: 30_000,
        enabled: true,
      },
      { name: 'no-oauth', type: 'http', url: 'https://example.com/open', oauth: false },
    ]);

    const raw = await fs.read('.bob/settings/mcp.json');
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!)).toEqual({
      mcpServers: {
        playwright: {
          command: 'npx',
          args: ['-y', '@playwright/mcp'],
          env: { BROWSER: 'chromium' },
          cwd: '/work',
          disabled: true,
        },
        docs: {
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer token' },
          timeout: 30_000,
        },
        'no-oauth': { url: 'https://example.com/open', oauth: { enabled: false } },
      },
    });
  });

  it('reads entries written by the Bob CLI', async () => {
    const fs = memoryFs({
      '.bob/settings/mcp.json': jsonFile({
        mcpServers: {
          remote: { url: 'https://example.com/mcp', alwaysAllow: ['search'] },
          local: { command: 'node', args: ['server.js'], disabled: true },
          enabledAgain: { command: 'node', disabled: false },
        },
      }),
    });

    const servers = await adapter.readServers(fs);

    expect(servers).toEqual([
      {
        name: 'remote',
        url: 'https://example.com/mcp',
        alwaysAllow: ['search'],
        transport: 'http',
        type: 'http',
      },
      { name: 'local', command: 'node', args: ['server.js'], enabled: false },
      { name: 'enabledAgain', command: 'node' },
    ]);
  });

  it('keeps Bob-only tool settings and unrelated config when rewriting a server', async () => {
    const fs = memoryFs({
      '.bob/settings/mcp.json': jsonFile({
        somethingElse: true,
        mcpServers: {
          docs: {
            type: 'http',
            url: 'https://old.example.com/mcp',
            headers: { 'X-Old': '1' },
            alwaysAllow: ['search'],
            disabledTools: ['delete'],
            disabled: true,
          },
        },
      }),
    });

    await adapter.writeServers(fs, [
      { name: 'docs', transport: 'http', type: 'http', url: 'https://new.example.com/mcp' },
    ]);

    expect(JSON.parse((await fs.read('.bob/settings/mcp.json'))!)).toEqual({
      somethingElse: true,
      mcpServers: {
        docs: {
          url: 'https://new.example.com/mcp',
          alwaysAllow: ['search'],
          disabledTools: ['delete'],
        },
      },
    });
  });

  it('round-trips oauth: false through its native opt-out object', async () => {
    const fs = memoryFs();
    const server: McpServerRegistration = {
      name: 'docs',
      transport: 'http',
      type: 'http',
      url: 'https://example.com/mcp',
      oauth: false,
    };

    await adapter.writeServers(fs, [server]);

    expect(JSON.parse((await fs.read('.bob/settings/mcp.json'))!)).toEqual({
      mcpServers: { docs: { url: 'https://example.com/mcp', oauth: { enabled: false } } },
    });
    expect(await adapter.readServers(fs)).toEqual([server]);
  });

  it.each([
    ['the opt-out object', { enabled: false }, false],
    ['a bare false', false, false],
    ['an enabled object', { enabled: true }, { enabled: true }],
    [
      'an opt-out with other settings',
      { enabled: false, clientId: 'abc' },
      { enabled: false, clientId: 'abc' },
    ],
    ['settings without enabled', { clientId: 'abc' }, { clientId: 'abc' }],
    ['an empty object', {}, {}],
  ])('reads oauth given as %s', async (_label, native, expected) => {
    const fs = memoryFs({
      '.bob/settings/mcp.json': jsonFile({
        mcpServers: { docs: { url: 'https://example.com/mcp', oauth: native } },
      }),
    });

    const [server] = await adapter.readServers(fs);

    expect(server.oauth).toEqual(expected);
  });

  it('leaves oauth absent when an HTTP server does not set it', async () => {
    const fs = memoryFs({
      '.bob/settings/mcp.json': jsonFile({
        mcpServers: { docs: { url: 'https://example.com/mcp' } },
      }),
    });

    const [server] = await adapter.readServers(fs);

    expect(server).not.toHaveProperty('oauth');
  });

  it('keeps Bob-only settings and stdio servers when OAuth is turned off', async () => {
    const mcpServers = {
      docs: {
        url: 'https://example.com/mcp',
        oauth: { enabled: false },
        alwaysAllow: ['search'],
        disabledTools: ['delete'],
      },
      local: { command: 'node', args: ['server.js'], alwaysAllow: ['read'] },
    };
    const fs = memoryFs({ '.bob/settings/mcp.json': jsonFile({ mcpServers }) });

    const servers = await adapter.readServers(fs);
    expect(servers).toEqual([
      { ...mcpServers.docs, name: 'docs', transport: 'http', type: 'http', oauth: false },
      { ...mcpServers.local, name: 'local' },
    ]);

    await adapter.writeServers(fs, servers);
    expect(JSON.parse((await fs.read('.bob/settings/mcp.json'))!)).toEqual({ mcpServers });
  });

  it('keeps OAuth off when a server read from Bob is written for other agents', async () => {
    const fs = memoryFs();
    await adapter.writeServers(fs, [
      { name: 'docs', type: 'http', url: 'https://example.com/mcp', oauth: false },
    ]);
    // The path AgentMcpConfigManager takes: registration -> McpServer -> registration.
    const servers = (await adapter.readServers(fs)).map((reg) =>
      mcpServerToRegistration(registrationToMcpServer(reg, ['bob']))
    );

    await codexMcpAdapter('codex.toml').writeServers(fs, servers);
    expect(parseTOML((await fs.read('codex.toml'))!)).toEqual({
      mcp_servers: { docs: { url: 'https://example.com/mcp' } },
    });

    await passthroughMcpAdapter('claude.json').writeServers(fs, servers);
    const claude = JSON.parse((await fs.read('claude.json'))!);
    expect(claude.mcpServers.docs).not.toHaveProperty('oauth');

    // Prime Agent's adapter lives in @emdash/plugins, which core cannot import. This stand-in
    // uses the same rule: every value except `false` turns OAuth on.
    const booleanOauthAdapter = createMcpAdapter({
      configPath: 'prime.json',
      format: 'json',
      serversKey: 'mcpServers',
      toNative: ({ url, oauth }) => ({ url, oauth: oauth !== false }),
      fromNative: (name, raw) => ({ ...raw, name }),
    });
    await booleanOauthAdapter.writeServers(fs, servers);
    expect(JSON.parse((await fs.read('prime.json'))!)).toEqual({
      mcpServers: { docs: { url: 'https://example.com/mcp', oauth: false } },
    });
  });
});

// ── Amp adapter ─────────────────────────────────────────────────────────────

describe('ampMcpAdapter', () => {
  const adapter = ampMcpAdapter();

  it('writes MCP servers to the literal amp.mcpServers key and preserves user settings', async () => {
    const fs = memoryFs({
      '.config/amp/settings.json': jsonFile({
        'amp.commands.allowlist': ['pnpm'],
        'amp.tools.disable': ['web_search'],
        'amp.mcpServers': { existing: { command: 'existing-server' } },
      }),
    });

    await adapter.writeServers(fs, [
      { name: 'filesystem', command: 'npx', args: ['-y', '@mcp/server'] },
    ]);

    const raw = await fs.read('.config/amp/settings.json');
    const parsed = JSON.parse(raw!) as Record<string, unknown>;

    expect(parsed['amp.commands.allowlist']).toEqual(['pnpm']);
    expect(parsed['amp.tools.disable']).toEqual(['web_search']);
    expect(parsed.amp).toBeUndefined();
    expect(parsed['amp.mcpServers']).toEqual({
      filesystem: { command: 'npx', args: ['-y', '@mcp/server'] },
    });
  });

  it('reads MCP servers from the literal amp.mcpServers key', async () => {
    const fs = memoryFs({
      '.config/amp/settings.json': jsonFile({
        'amp.mcpServers': { docs: { url: 'https://example.com/mcp', type: 'http' } },
      }),
    });

    await expect(adapter.readServers(fs)).resolves.toEqual([
      { name: 'docs', url: 'https://example.com/mcp', type: 'http' },
    ]);
  });

  it('reads MCP servers from the legacy mcpServers key', async () => {
    const fs = memoryFs({
      '.amp/config.json': jsonFile({
        mcpServers: { legacy: { command: 'legacy-server' } },
      }),
    });

    await expect(adapter.readServers(fs)).resolves.toEqual([
      { name: 'legacy', command: 'legacy-server' },
    ]);
  });

  it('removes MCP servers from canonical and legacy keys', async () => {
    const fs = memoryFs({
      '.config/amp/settings.json': jsonFile({
        'amp.mcpServers': { gone: { command: 'canonical-server' } },
      }),
      '.amp/config.json': jsonFile({
        mcpServers: { gone: { command: 'legacy-server' } },
      }),
    });

    await adapter.removeServer(fs, 'gone');

    const canonical = JSON.parse((await fs.read('.config/amp/settings.json'))!) as Record<
      string,
      unknown
    >;
    const legacy = JSON.parse((await fs.read('.amp/config.json'))!) as Record<string, unknown>;
    expect(canonical['amp.mcpServers']).toEqual({});
    expect(legacy.mcpServers).toEqual({});
  });
});

// ── Codex TOML adapter ──────────────────────────────────────────────────────

describe('codexMcpAdapter', () => {
  const adapter = codexMcpAdapter('.codex/config.toml');

  it('backs up a commented TOML config once before rewrite', async () => {
    const fs = memoryFs({
      '.codex/config.toml': '# Keep this note\nmodel = "gpt-5"\n',
    });
    await adapter.writeServers(fs, [{ name: 'new', command: 'node' }]);
    const backup = await fs.read('.codex/config.toml.bak');
    expect(backup).toContain('# Keep this note');
    await adapter.writeServers(fs, [{ name: 'new', command: 'node' }]);
    expect(await fs.read('.codex/config.toml.bak')).toBe(backup);
  });

  it('does not consume a backup slot for a comment-free config', async () => {
    const fs = memoryFs({ '.codex/config.toml': 'model = "gpt-5"\n' });
    await adapter.writeServers(fs, [{ name: 'new', command: 'node' }]);
    expect(await fs.read('.codex/config.toml.bak')).toBeNull();

    await fs.write('.codex/config.toml', '# added later\nmodel = "gpt-5"\n');
    await adapter.writeServers(fs, [{ name: 'newer', command: 'node' }]);
    expect(await fs.read('.codex/config.toml.bak')).toContain('# added later');
  });

  it('uses a numbered backup when an unrelated .bak already exists', async () => {
    const fs = memoryFs({
      '.codex/config.toml': '# preserve this\nmodel = "gpt-5"\n',
      '.codex/config.toml.bak': 'unrelated backup\n',
    });
    await adapter.writeServers(fs, [{ name: 'new', command: 'node' }]);
    expect(await fs.read('.codex/config.toml.bak')).toBe('unrelated backup\n');
    expect(await fs.read('.codex/config.toml.bak.1')).toContain('# preserve this');
  });

  it('maps HTTP headers to Codex http_headers on write', async () => {
    const fs = memoryFs({
      '.codex/config.toml': 'model = "gpt-5"\n',
    });

    await adapter.writeServers(fs, [
      {
        name: 'docs',
        transport: 'http',
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer token' },
      },
    ]);

    const raw = await fs.read('.codex/config.toml');
    const parsed = parseTOML(raw!) as Record<string, unknown>;
    const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;

    expect(parsed.model).toBe('gpt-5');
    expect(servers.docs.url).toBe('https://example.com/mcp');
    expect(servers.docs.type).toBeUndefined();
    expect(servers.docs.transport).toBeUndefined();
    expect(servers.docs.headers).toBeUndefined();
    expect(servers.docs.http_headers).toEqual({ Authorization: 'Bearer token' });
  });

  it('leaves out an oauth: false opt-out, which Codex cannot parse', async () => {
    const fs = memoryFs();

    await adapter.writeServers(fs, [
      {
        name: 'docs',
        transport: 'http',
        type: 'http',
        url: 'https://example.com/mcp',
        oauth: false,
      },
    ]);

    const parsed = parseTOML((await fs.read('.codex/config.toml'))!) as Record<string, unknown>;
    const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
    expect(servers.docs).toEqual({ url: 'https://example.com/mcp' });
  });

  it('reads Codex HTTP headers into the canonical headers field', async () => {
    const fs = memoryFs({
      '.codex/config.toml': [
        '[mcp_servers.docs]',
        'url = "https://example.com/mcp"',
        '',
        '[mcp_servers.docs.http_headers]',
        'Authorization = "Bearer token"',
      ].join('\n'),
    });

    const result = await adapter.readServers(fs);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      name: 'docs',
      transport: 'http',
      type: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer token' },
    });
    expect(result[0].http_headers).toBeUndefined();
  });
});

// ── Grok TOML adapter ───────────────────────────────────────────────────────

describe('grokMcpAdapter', () => {
  const adapter = grokMcpAdapter('.grok/config.toml');

  it('writes stdio servers with command/args/env and enabled=true, preserving config', async () => {
    const fs = memoryFs({
      '.grok/config.toml': '[models]\ndefault = "grok-build"\n',
    });

    await adapter.writeServers(fs, [
      {
        name: 'postgres',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-postgres'],
        env: { DATABASE_URL: 'postgres://localhost/mydb' },
      },
    ]);

    const raw = await fs.read('.grok/config.toml');
    const parsed = parseTOML(raw!) as Record<string, unknown>;
    const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;

    expect((parsed.models as Record<string, unknown>).default).toBe('grok-build');
    expect(servers.postgres).toEqual({
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres'],
      env: { DATABASE_URL: 'postgres://localhost/mydb' },
      enabled: true,
    });
  });

  it('writes HTTP servers with url/headers, keeping the canonical headers key', async () => {
    const fs = memoryFs();

    await adapter.writeServers(fs, [
      {
        name: 'sentry',
        transport: 'http',
        type: 'http',
        url: 'https://mcp.sentry.dev/mcp',
        headers: { Authorization: 'Bearer tok' },
      },
    ]);

    const raw = await fs.read('.grok/config.toml');
    const parsed = parseTOML(raw!) as Record<string, unknown>;
    const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;

    expect(servers.sentry).toEqual({
      url: 'https://mcp.sentry.dev/mcp',
      headers: { Authorization: 'Bearer tok' },
      enabled: true,
    });
  });

  it('preserves an explicit enabled=false', async () => {
    const fs = memoryFs();

    await adapter.writeServers(fs, [{ name: 'off', command: 'node', enabled: false }]);

    const parsed = parseTOML((await fs.read('.grok/config.toml'))!) as Record<string, unknown>;
    const servers = parsed.mcp_servers as Record<string, Record<string, unknown>>;
    expect(servers.off.enabled).toBe(false);
  });

  it('reads stdio and http servers, inferring transport from url presence', async () => {
    const fs = memoryFs({
      '.grok/config.toml': [
        '[mcp_servers.postgres]',
        'command = "npx"',
        'args = ["-y", "@modelcontextprotocol/server-postgres"]',
        'enabled = true',
        '',
        '[mcp_servers.postgres.env]',
        'DATABASE_URL = "postgres://localhost/mydb"',
        '',
        '[mcp_servers.sentry]',
        'url = "https://mcp.sentry.dev/mcp"',
        'enabled = true',
        '',
        '[mcp_servers.sentry.headers]',
        'Authorization = "Bearer tok"',
      ].join('\n'),
    });

    const result = await adapter.readServers(fs);

    expect(result).toContainEqual({
      name: 'postgres',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres'],
      enabled: true,
      env: { DATABASE_URL: 'postgres://localhost/mydb' },
    });
    expect(result).toContainEqual({
      name: 'sentry',
      transport: 'http',
      type: 'http',
      url: 'https://mcp.sentry.dev/mcp',
      enabled: true,
      headers: { Authorization: 'Bearer tok' },
    });
  });

  it('round-trips a server read then written back', async () => {
    const fs = memoryFs({
      '.grok/config.toml': [
        '[mcp_servers.docs]',
        'url = "https://example.com/mcp"',
        'enabled = true',
      ].join('\n'),
    });

    const servers = await adapter.readServers(fs);
    await adapter.writeServers(fs, servers);

    const parsed = parseTOML((await fs.read('.grok/config.toml'))!) as Record<string, unknown>;
    const written = parsed.mcp_servers as Record<string, Record<string, unknown>>;
    expect(written.docs).toEqual({
      url: 'https://example.com/mcp',
      enabled: true,
    });
  });

  it('removes only the named server', async () => {
    const fs = memoryFs({
      '.grok/config.toml': [
        '[mcp_servers.keep]',
        'command = "k"',
        'enabled = true',
        '',
        '[mcp_servers.gone]',
        'command = "g"',
        'enabled = true',
      ].join('\n'),
    });

    await adapter.removeServer(fs, 'gone');

    const result = await adapter.readServers(fs);
    expect(result.map((r) => r.name)).toEqual(['keep']);
  });
});

// ── OpenCode adapter ────────────────────────────────────────────────────────

describe('opencodeMcpAdapter', () => {
  const adapter = opencodeMcpAdapter('.config/opencode/opencode.json');

  it('writes local servers using OpenCode environment and enabled fields', async () => {
    const fs = memoryFs();

    await adapter.writeServers(fs, [
      {
        name: 'playwright',
        command: 'npx',
        args: ['-y', '@playwright/mcp'],
        env: { BROWSER: 'chromium' },
        enabled: false,
        cwd: './tools',
        timeout: 10_000,
      },
    ]);

    const raw = await fs.read('.config/opencode/opencode.json');
    const parsed = JSON.parse(raw!) as {
      mcp: Record<string, Record<string, unknown>>;
    };

    expect(parsed.mcp.playwright).toEqual({
      type: 'local',
      command: ['npx', '-y', '@playwright/mcp'],
      enabled: false,
      environment: { BROWSER: 'chromium' },
      cwd: './tools',
      timeout: 10_000,
    });
  });

  it('reads current OpenCode server fields', async () => {
    const fs = memoryFs({
      '.config/opencode/opencode.json': jsonFile({
        mcp: {
          local: {
            type: 'local',
            command: ['npx', '-y', '@local/mcp'],
            enabled: false,
            environment: { LOCAL: '1' },
            cwd: './mcp',
            timeout: 20_000,
          },
          remote: {
            type: 'remote',
            url: 'https://example.com/mcp',
            enabled: false,
            headers: { Authorization: 'Bearer token' },
            oauth: false,
            timeout: 30_000,
          },
          inherited: { enabled: false },
        },
      }),
    });

    const result = await adapter.readServers(fs);

    expect(result).toContainEqual({
      name: 'local',
      command: 'npx',
      args: ['-y', '@local/mcp'],
      enabled: false,
      env: { LOCAL: '1' },
      cwd: './mcp',
      timeout: 20_000,
    });
    expect(result).toContainEqual({
      name: 'remote',
      type: 'http',
      url: 'https://example.com/mcp',
      enabled: false,
      headers: { Authorization: 'Bearer token' },
      oauth: false,
      timeout: 30_000,
    });
    expect(result).toContainEqual({ name: 'inherited', enabled: false });

    await adapter.writeServers(fs, result);

    const raw = await fs.read('.config/opencode/opencode.json');
    const parsed = JSON.parse(raw!) as {
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(parsed.mcp.inherited).toEqual({ enabled: false });
  });

  it('prefers canonical environment when reading local OpenCode servers', async () => {
    const fs = memoryFs({
      '.config/opencode/opencode.json': jsonFile({
        mcp: {
          local: {
            type: 'local',
            command: ['npx', '-y', '@local/mcp'],
            env: { LEGACY: '1' },
            environment: { CANONICAL: '1' },
          },
        },
      }),
    });

    const result = await adapter.readServers(fs);

    expect(result).toContainEqual({
      name: 'local',
      command: 'npx',
      args: ['-y', '@local/mcp'],
      env: { CANONICAL: '1' },
    });
  });
});

// ── MiMo Code adapter ───────────────────────────────────────────────────────

describe('mimocodeMcpAdapter', () => {
  const adapter = mimocodeMcpAdapter();

  it('writes global MiMo Code MCP config using the OpenCode-compatible schema', async () => {
    const fs = memoryFs();

    await adapter.writeServers(fs, [
      {
        name: 'playwright',
        command: 'npx',
        args: ['-y', '@playwright/mcp'],
        env: { BROWSER: 'chromium' },
        enabled: false,
      },
      {
        name: 'docs',
        transport: 'http',
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer token' },
        timeout: 30_000,
      },
    ]);

    const raw = await fs.read('.config/mimocode/mimocode.json');
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as { mcp: Record<string, Record<string, unknown>> };

    expect(parsed.mcp.playwright).toEqual({
      type: 'local',
      command: ['npx', '-y', '@playwright/mcp'],
      enabled: false,
      environment: { BROWSER: 'chromium' },
    });
    expect(parsed.mcp.docs).toEqual({
      type: 'remote',
      url: 'https://example.com/mcp',
      enabled: true,
      headers: {
        Authorization: 'Bearer token',
        Accept: 'application/json, text/event-stream',
      },
      timeout: 30_000,
    });
  });

  it('reads lower-priority MiMo Code config paths', async () => {
    const fs = memoryFs({
      '.config/mimocode/config.json': jsonFile({
        mcp: {
          globalLegacy: {
            type: 'local',
            command: ['node', 'server.js'],
          },
        },
      }),
      '.mimocode/mimocode.json': jsonFile({
        mcp: {
          local: {
            type: 'local',
            command: ['npx', '-y', '@local/mcp'],
            environment: { LOCAL: '1' },
          },
        },
      }),
    });

    await expect(adapter.readServers(fs)).resolves.toEqual([
      {
        name: 'globalLegacy',
        command: 'node',
        args: ['server.js'],
      },
      {
        name: 'local',
        command: 'npx',
        args: ['-y', '@local/mcp'],
        env: { LOCAL: '1' },
      },
    ]);
  });
});

// ── Crush adapter ───────────────────────────────────────────────────────────

describe('crushMcpAdapter', () => {
  const adapter = crushMcpAdapter('.config/crush/crush.json');

  it('writes servers under the mcp key and preserves unrelated config', async () => {
    const fs = memoryFs({
      '.config/crush/crush.json': jsonFile({ options: { debug: true } }),
    });

    await adapter.writeServers(fs, [
      {
        name: 'docs',
        transport: 'http',
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer $TOKEN' },
      },
    ]);

    const raw = await fs.read('.config/crush/crush.json');
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    const servers = parsed.mcp as Record<string, Record<string, unknown>>;

    expect(parsed.options).toEqual({ debug: true });
    expect(servers.docs).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer $TOKEN' },
    });
  });

  it('maps transport to type when writing servers without a type', async () => {
    const fs = memoryFs({});

    await adapter.writeServers(fs, [
      {
        name: 'docs',
        transport: 'http',
        url: 'https://example.com/mcp',
      },
    ]);

    const raw = await fs.read('.config/crush/crush.json');
    const parsed = JSON.parse(raw!) as Record<string, unknown>;
    const servers = parsed.mcp as Record<string, Record<string, unknown>>;

    expect(servers.docs).toEqual({
      type: 'http',
      url: 'https://example.com/mcp',
    });
  });

  it('reads stdio and http servers from the mcp key', async () => {
    const fs = memoryFs({
      '.config/crush/crush.json': jsonFile({
        mcp: {
          local: { type: 'stdio', command: 'node', args: ['server.js'] },
          remote: { type: 'http', url: 'https://example.com/mcp' },
        },
      }),
    });

    await expect(adapter.readServers(fs)).resolves.toEqual([
      { name: 'local', type: 'stdio', command: 'node', args: ['server.js'] },
      { name: 'remote', type: 'http', url: 'https://example.com/mcp' },
    ]);
  });
});

// ── Prototype-like keys ─────────────────────────────────────────────────────

describe('MCP adapters with prototype-like names and keys', () => {
  const proto = Object.prototype as Record<string, unknown>;
  afterEach(() => {
    delete proto.polluted;
  });

  const unusualNames = ['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString'];

  it.each(unusualNames)('round-trips a JSON server named %s', async (name) => {
    const adapter = passthroughMcpAdapter('.test/mcp.json');
    const fs = memoryFs({
      '.test/mcp.json': jsonFile({ mcpServers: { other: { command: 'y' } }, keep: 1 }),
    });

    await adapter.writeServers(fs, [
      { name: 'other', command: 'y' },
      { name, command: 'x', args: ['--flag'] },
    ]);
    const written = JSON.parse((await fs.read('.test/mcp.json'))!) as {
      mcpServers: Record<string, unknown>;
      keep: number;
    };
    expect(Object.keys(written.mcpServers)).toEqual(['other', name]);
    expect(written.keep).toBe(1);
    expect(await adapter.readServers(fs)).toEqual([
      { name: 'other', command: 'y' },
      { name, command: 'x', args: ['--flag'] },
    ]);

    await adapter.removeServer(fs, name);
    expect(await adapter.readServers(fs)).toEqual([{ name: 'other', command: 'y' }]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each(unusualNames)('round-trips a TOML server named %s', async (name) => {
    const adapter = codexMcpAdapter();
    const fs = memoryFs();
    await adapter.writeServers(fs, [{ name, command: 'x' }]);
    expect(await adapter.readServers(fs)).toEqual([{ name, command: 'x' }]);
    await adapter.removeServer(fs, name);
    expect(await adapter.readServers(fs)).toEqual([]);
  });

  it.each(['__proto__', 'constructor'])(
    'keeps Bob-only settings of an existing server named %s',
    async (name) => {
      const adapter = bobMcpAdapter();
      const fs = memoryFs({
        '.bob/settings/mcp.json': `{"mcpServers":{"${name}":{"command":"old","alwaysAllow":["read"]}}}`,
      });
      await adapter.writeServers(fs, [{ name, command: 'new' }]);
      const written = JSON.parse((await fs.read('.bob/settings/mcp.json'))!) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(Object.hasOwn(written.mcpServers, name)).toBe(true);
      expect(Object.getOwnPropertyDescriptor(written.mcpServers, name)?.value).toEqual({
        command: 'new',
        alwaysAllow: ['read'],
      });
    }
  );

  it.each(['__proto__', 'constructor', 'toString'])(
    'leaves the file untouched when removing an absent server named %s',
    async (name) => {
      const adapter = passthroughMcpAdapter('.test/mcp.json');
      const original = '{"mcpServers":{"a":{"command":"y"}}}';
      const fs = memoryFs({ '.test/mcp.json': original });
      await adapter.removeServer(fs, name);
      expect(await fs.read('.test/mcp.json')).toBe(original);
    }
  );

  it('keeps an own __proto__ key in server fields as data', async () => {
    const adapter = passthroughMcpAdapter('.test/mcp.json');
    const fs = memoryFs({
      '.test/mcp.json':
        '{"mcpServers":{"s":{"command":"x","env":{"__proto__":{"polluted":"yes"}}}}}',
    });
    const [server] = await adapter.readServers(fs);
    expect(Object.hasOwn(server?.env ?? {}, '__proto__')).toBe(true);
    await adapter.writeServers(fs, [server!]);
    expect(await fs.read('.test/mcp.json')).toContain('"__proto__"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('does not read a servers key inherited from Object.prototype', async () => {
    const adapter = createMcpAdapter({
      configPath: '.test/mcp.json',
      format: 'json',
      serversKey: 'toString',
      serversKeyIsLiteral: true,
      toNative: ({ name: _name, ...rest }) => rest,
      fromNative: (name, raw) => ({ name, ...raw }),
    });
    const fs = memoryFs({ '.test/mcp.json': '{}' });
    expect(await adapter.readServers(fs)).toEqual([]);
  });

  it.each([
    ['a dotted path', '__proto__.polluted', false],
    ['a nested dotted path', 'settings.constructor.prototype', false],
    ['a literal key', '__proto__', true],
  ])('refuses an unsafe servers key in %s', async (_label, serversKey, serversKeyIsLiteral) => {
    const adapter = createMcpAdapter({
      configPath: '.test/mcp.json',
      format: 'json',
      serversKey,
      serversKeyIsLiteral,
      toNative: ({ name: _name, ...rest }) => rest,
      fromNative: (name, raw) => ({ name, ...raw }),
    });
    const fs = memoryFs();
    await expect(adapter.writeServers(fs, [{ name: 's', command: 'x' }])).rejects.toThrow(
      /Unsafe MCP config key/
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(await fs.read('.test/mcp.json')).toBeNull();
  });
});
