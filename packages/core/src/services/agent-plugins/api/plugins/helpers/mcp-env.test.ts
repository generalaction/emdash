import { describe, expect, it } from 'vitest';
import { opencodeMcpAdapter } from './mcp';
import { memoryFs } from './test-support';

// Guards 303716e20f (fix(mcp): keep env when forwarding servers to OpenCode):
// HTTP servers written to OpenCode remote servers must keep their env.
describe('MCP adapters keep env on HTTP servers', () => {
  it('opencodeMcpAdapter writes env for a remote server', async () => {
    const fs = memoryFs();
    await opencodeMcpAdapter().writeServers(fs, [
      { name: 'remote', type: 'http', url: 'https://mcp.example.com', env: { TOKEN_VAR: 'x' } },
    ]);
    const parsed = JSON.parse((await fs.read('.config/opencode/opencode.json'))!) as {
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(parsed.mcp.remote?.env).toEqual({ TOKEN_VAR: 'x' });
  });
});
