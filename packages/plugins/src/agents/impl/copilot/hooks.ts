import {
  buildFlatJsonHookConfig,
  configRoots,
  envConfigRoot,
  makeNotificationHookCommand,
  makeStdinHookCommand,
} from '@emdash/core/services/agent-plugins/api/plugins/helpers';

export const COPILOT_HOOKS_PATH = 'hooks/emdash.json';

export function buildCopilotHookConfig() {
  return {
    ...buildFlatJsonHookConfig(
      COPILOT_HOOKS_PATH,
      [
        { hookKey: 'agentStop', command: makeStdinHookCommand('stop') },
        { hookKey: 'sessionStart', command: makeStdinHookCommand('session') },
        { hookKey: 'permissionRequest', command: makeNotificationHookCommand('permission_prompt') },
      ],
      { version: 1 }
    ),
    resolveConfigRoots: configRoots(envConfigRoot('COPILOT_HOME', '.copilot')),
  };
}
