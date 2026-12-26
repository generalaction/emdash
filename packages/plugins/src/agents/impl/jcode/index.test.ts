import type { CommandContext } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

const baseContext: CommandContext = {
  cli: 'jcode',
  autoApprove: false,
  initialPrompt: undefined,
  sessionId: '550e8400-e29b-41d4-a716-446655440000',
  providerSessionId: undefined,
  isResuming: false,
  model: '',
};

function build(context: Partial<CommandContext> = {}) {
  return provider.behavior.prompt!.buildCommand({ ...baseContext, ...context });
}

describe('jcode provider', () => {
  it('registers the documented install script for macOS and Linux only', () => {
    const dependency = provider.capabilities.hostDependency;
    const installScript = 'curl -fsSL https://jcode.sh/install | bash';

    expect(dependency.id).toBe('jcode');
    expect(dependency.binaryNames).toEqual(['jcode']);
    expect(dependency.installCommands?.macos).toEqual([
      expect.objectContaining({ method: 'curl', command: installScript }),
    ]);
    expect(dependency.installCommands?.linux).toEqual([
      expect.objectContaining({ method: 'curl', command: installScript }),
    ]);
    expect(dependency.installCommands?.windows).toBeUndefined();
  });

  it('declares ACP, PTY-only prompts, and no hooks, auto-approve, MCP, or resume', () => {
    const { capabilities } = provider;

    expect(capabilities.acp.kind).toBe('supported');
    expect(capabilities.prompt.kind).toBe('pty-only');
    expect(capabilities.sessions.kind).toBe('stateless');
    expect(capabilities.autoApprove.kind).toBe('none');
    expect(capabilities.hooks.kind).toBe('none');
    expect(capabilities.mcp.kind).toBe('none');
    expect(provider.behavior.hooks).toBeUndefined();
    expect(provider.behavior.mcp).toBeUndefined();
  });

  it('starts the stdio ACP adapter', () => {
    expect(
      provider.behavior.acp!.buildSpawn({
        cli: 'jcode',
        cwd: '/home/user/project',
        env: {},
      })
    ).toEqual({
      command: 'jcode',
      args: ['acp'],
    });
  });

  it('launches the TUI without arguments when no model is set', () => {
    expect(build()).toEqual({ command: 'jcode', args: [], env: {} });
  });

  it('launches the TUI with the selected model', () => {
    expect(build({ model: 'claude-opus-4-6' })).toEqual({
      command: 'jcode',
      args: ['--model', 'claude-opus-4-6'],
      env: {},
    });
  });

  it('keeps the initial prompt, auto-approve, and resume state out of argv', () => {
    expect(
      build({
        autoApprove: true,
        initialPrompt: 'Fix the bug',
        isResuming: true,
        providerSessionId: 'session_abc',
      })
    ).toEqual({ command: 'jcode', args: [], env: {} });
  });
});
