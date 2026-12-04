import { describe, expect, it } from 'vitest';
import type { PluginFs } from '#primitives/plugin-fs/api';
import { geminiMcpAdapter, opencodeMcpAdapter } from './mcp';

// Guards 303716e20f (fix(mcp): keep env when forwarding servers to Gemini/OpenCode):
// HTTP servers written to Gemini/Qwen and OpenCode remote servers must keep their env.
function createMemoryFs(): PluginFs {
  const store = new Map<string, string>();
  return {
    async read(path) {
      return store.get(path) ?? null;
    },
    async write(path, content) {
      store.set(path, content);
    },
    async delete(path) {
      store.delete(path);
    },
    async exists(path) {
      return store.has(path);
    },
    async list() {
      return [];
    },
  };
}

describe('MCP adapters keep env on HTTP servers', () => {
  it('geminiMcpAdapter writes env for an http server', async () => {
    const fs = createMemoryFs();
    await geminiMcpAdapter().writeServers(fs, [
      { name: 'remote', type: 'http', url: 'https://mcp.example.com', env: { TOKEN_VAR: 'x' } },
    ]);
    const parsed = JSON.parse((await fs.read('.gemini/settings.json'))!) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsed.mcpServers.remote?.env).toEqual({ TOKEN_VAR: 'x' });
  });

  it('opencodeMcpAdapter writes env for a remote server', async () => {
    const fs = createMemoryFs();
    await opencodeMcpAdapter().writeServers(fs, [
      { name: 'remote', type: 'http', url: 'https://mcp.example.com', env: { TOKEN_VAR: 'x' } },
    ]);
    const parsed = JSON.parse((await fs.read('.config/opencode/opencode.json'))!) as {
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(parsed.mcp.remote?.env).toEqual({ TOKEN_VAR: 'x' });
  });
});
