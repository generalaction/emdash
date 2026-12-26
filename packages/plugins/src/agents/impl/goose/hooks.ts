import type { HookRegistration } from '@emdash/core/services/agent-plugins/api/plugins';
import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';
import {
  buildNestedJsonHookConfig,
  configRoots,
  homeConfigRoot,
  makeStdinHookCommand,
  writeJsonConfig,
} from '@emdash/core/services/agent-plugins/api/plugins/helpers';

export const GOOSE_PLUGIN_MANIFEST_PATH = 'plugins/emdash/plugin.json';
export const GOOSE_HOOKS_PATH = 'plugins/emdash/hooks/hooks.json';

const GOOSE_PLUGIN_MANIFEST = {
  name: 'emdash',
  version: '0.1.0',
  description: 'Emdash lifecycle hooks for Goose sessions',
};

const GOOSE_HOOK_SPECS = [
  { hookKey: 'SessionStart', command: makeStdinHookCommand('session') },
  { hookKey: 'UserPromptSubmit', command: makeStdinHookCommand('start') },
  { hookKey: 'PreToolUse', command: makeStdinHookCommand('start') },
  { hookKey: 'PostToolUse', command: makeStdinHookCommand('tool-use') },
  { hookKey: 'PostToolUseFailure', command: makeStdinHookCommand('start') },
  { hookKey: 'Stop', command: makeStdinHookCommand('stop') },
  { hookKey: 'SessionEnd', command: makeStdinHookCommand('stop') },
];

export function buildGooseHookConfig() {
  const shared = buildNestedJsonHookConfig(GOOSE_HOOKS_PATH, GOOSE_HOOK_SPECS);
  return {
    ...shared,
    resolveConfigRoots: configRoots(homeConfigRoot('.agents')),
    async writeHooks(fs: PluginFs, hooks: HookRegistration[]): Promise<string[]> {
      await writeJsonConfig(fs, GOOSE_PLUGIN_MANIFEST_PATH, GOOSE_PLUGIN_MANIFEST);
      await shared.writeHooks(fs, hooks);
      return [GOOSE_PLUGIN_MANIFEST_PATH, GOOSE_HOOKS_PATH];
    },
  };
}
