import { describe, expect, it } from 'vitest';
import { provider } from './index';

it('recognizes only the adapter diagnostic for an exited CLI', () => {
  const terminated = provider.behavior.acp?.isPromptSessionTerminated;
  const message =
    'Internal error: The Claude Agent process exited unexpectedly. Please start a new session.';
  expect(terminated?.(Object.assign(new Error(message), { code: -32603 }))).toBe(true);
  expect(terminated?.(Object.assign(new Error(message), { code: -32002 }))).toBe(false);
  expect(terminated?.(Object.assign(new Error('Internal error'), { code: -32603 }))).toBe(false);
});

describe('Claude Code host dependency', () => {
  const windows = provider.capabilities.hostDependency.installCommands?.windows ?? [];

  it('lists the native installer first on Windows, unchanged', () => {
    expect(windows[0]).toMatchObject({
      method: 'curl',
      command:
        'curl -fsSL https://claude.ai/install.cmd -o install.cmd && install.cmd && del install.cmd',
      uninstallCommand: 'claude uninstall',
    });
  });

  it('offers WinGet on Windows with its own update and uninstall commands', () => {
    expect(windows.find((option) => option.method === 'winget')).toMatchObject({
      command: 'winget install Anthropic.ClaudeCode',
      updateCommand: 'winget upgrade Anthropic.ClaudeCode',
      uninstallCommand: 'winget uninstall Anthropic.ClaudeCode',
    });
  });

  it('does not offer WinGet on macOS or Linux', () => {
    const { macos = [], linux = [] } = provider.capabilities.hostDependency.installCommands ?? {};
    expect([...macos, ...linux].some((option) => option.method === 'winget')).toBe(false);
  });
});
