import type { CommandContext } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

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

  it('keeps user extra args after the subcommand', () => {
    expect(buildCommand({ extraArgs: ['--model', 'auto'] }).args).toEqual([
      'run',
      '--model',
      'auto',
    ]);
  });
});
