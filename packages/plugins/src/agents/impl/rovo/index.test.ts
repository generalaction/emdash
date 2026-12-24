import { mcpServerToRegistration, registrationToMcpServer } from '@emdash/core/primitives/mcp/api';
import type { CommandContext, PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

function memoryFs(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const fs: PluginFs = {
    read: async (path) => store.get(path) ?? null,
    write: async (path, content) => void store.set(path, content),
    delete: async (path) => void store.delete(path),
    exists: async (path) => store.has(path),
    list: async () => [],
  };
  return { fs, store };
}

function ctx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    cli: '/Users/me/.local/bin/rovo',
    autoApprove: false,
    isResuming: false,
    model: '',
    ...overrides,
  };
}

function buildCommand(overrides: Partial<CommandContext> = {}) {
  return provider.behavior.prompt!.buildCommand(ctx(overrides));
}

describe('Rovo plugin', () => {
  it('probes the rovo binary and offers the Rovo CLI installer', () => {
    const dependency = provider.capabilities.hostDependency;

    expect(dependency.binaryNames).toEqual(['rovo']);
    for (const platform of ['macos', 'linux'] as const) {
      expect(dependency.installCommands?.[platform]).toEqual([
        {
          method: 'curl',
          command: 'curl -fsSL https://acli.atlassian.com/plugins/rovodev/install | bash',
          recommended: true,
          // The installer writes to ~/.local, so it never needs sudo.
          elevation: 'never',
        },
      ]);
    }
    expect(provider.validate()).toEqual([]);
  });

  it('leaves the first prompt to the TUI', () => {
    expect(provider.capabilities.prompt).toEqual({ kind: 'pty-only' });
  });
});

describe('Rovo terminal command', () => {
  it('opens the Rovo TUI with `rovo run`', () => {
    expect(buildCommand()).toEqual({
      command: '/Users/me/.local/bin/rovo',
      args: ['run'],
      env: {},
    });
    expect(buildCommand({ autoApprove: true }).args).toEqual(['run', '--yolo']);
  });

  it('never passes the prompt, which would make `rovo run` answer once and exit', () => {
    const args = buildCommand({ autoApprove: true, initialPrompt: 'fix the build' }).args;

    expect(args).toEqual(['run', '--yolo']);
  });

  it('passes the conversation model without turning the TUI prompt into a one-shot run', () => {
    const args = buildCommand({ model: 'auto', autoApprove: true, initialPrompt: 'review' }).args;

    expect(args).toEqual(['run', '--yolo', '--model', 'auto']);
  });

  it('keeps user extra args after the subcommand', () => {
    expect(buildCommand({ extraArgs: ['--model', 'auto'] }).args).toEqual([
      'run',
      '--model',
      'auto',
    ]);
  });
});

describe('Rovo MCP config', () => {
  it('syncs stdio and HTTP servers, and leaves loading them in chats to Rovo', () => {
    expect(provider.capabilities.mcp).toEqual({
      kind: 'supported',
      scope: 'global',
      supportedTransports: ['stdio', 'http'],
      agentLoadsConfig: true,
    });
  });

  it('writes ~/.rovo/mcp.json with the transport on every server', async () => {
    const { fs, store } = memoryFs();

    await provider.behavior.mcp!.writeServers(fs, [
      {
        name: 'playwright',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@playwright/mcp'],
        env: { BROWSER: 'chromium' },
      },
      {
        name: 'docs',
        transport: 'http',
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer token' },
      },
    ]);

    expect([...store.keys()]).toEqual(['.rovo/mcp.json']);
    expect(JSON.parse(store.get('.rovo/mcp.json')!)).toEqual({
      mcpServers: {
        playwright: {
          command: 'npx',
          args: ['-y', '@playwright/mcp'],
          env: { BROWSER: 'chromium' },
          transport: 'stdio',
        },
        docs: {
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer token' },
          transport: 'http',
        },
      },
    });
  });

  it('keeps an SSE server on SSE, and its Rovo-only settings, when it is edited', async () => {
    const { fs, store } = memoryFs({
      '.rovo/mcp.json': JSON.stringify({
        mcpServers: {
          legacy: {
            url: 'https://example.com/v1/sse',
            transport: 'sse',
            enable_instructions: false,
          },
        },
      }),
    });
    const mcp = provider.behavior.mcp!;

    const [legacy] = await mcp.readServers(fs);
    // Emdash has no SSE transport: the server is listed, and handed back, as HTTP.
    const edited = registrationToMcpServer(legacy, ['rovo']);
    expect(edited.transport).toBe('http');
    await mcp.writeServers(fs, [
      mcpServerToRegistration({ ...edited, headers: { Authorization: 'Bearer token' } }),
    ]);

    expect(JSON.parse(store.get('.rovo/mcp.json')!).mcpServers.legacy).toEqual({
      url: 'https://example.com/v1/sse',
      headers: { Authorization: 'Bearer token' },
      transport: 'sse',
      enable_instructions: false,
    });
  });
});
