import type { CommandContext } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

const baseContext: CommandContext = {
  cli: 'trae-cli',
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

describe('trae provider', () => {
  it('registers the trae-cli binary and only the capabilities Trae Agent supports', () => {
    expect(provider.capabilities.hostDependency.binaryNames).toEqual(['trae-cli']);
    expect(provider.capabilities.hostDependency.installDocs).toBe(
      'https://github.com/bytedance/trae-agent#-installation'
    );
    expect(provider.capabilities.prompt.kind).toBe('pty-only');
    expect(provider.capabilities.sessions.kind).toBe('stateless');
    expect(provider.capabilities.acp.kind).not.toBe('supported');
    expect(provider.capabilities.autoApprove.kind).not.toBe('supported');
    expect(provider.behavior.acp).toBeUndefined();
    expect(provider.behavior.hooks).toBeUndefined();
    expect(provider.behavior.mcp).toBeUndefined();
  });

  it('opens the interactive TUI without the initial prompt, session id, or approval flags', () => {
    expect(build({ autoApprove: true, initialPrompt: 'Fix the bug' })).toEqual({
      command: 'trae-cli',
      args: ['interactive'],
      env: {},
    });
  });

  it('passes the selected model and user extra args to the interactive command', () => {
    expect(
      build({
        model: 'claude-sonnet-4-20250514',
        extraArgs: ['--provider', 'anthropic', '--config-file', '/home/test/trae_config.yaml'],
      })
    ).toEqual({
      command: 'trae-cli',
      args: [
        'interactive',
        '--model',
        'claude-sonnet-4-20250514',
        '--provider',
        'anthropic',
        '--config-file',
        '/home/test/trae_config.yaml',
      ],
      env: {},
    });
  });

  it('starts a new interactive session when Emdash resumes, because Trae cannot resume', () => {
    expect(build({ isResuming: true, providerSessionId: 'trae-session' })).toEqual({
      command: 'trae-cli',
      args: ['interactive'],
      env: {},
    });
  });
});
