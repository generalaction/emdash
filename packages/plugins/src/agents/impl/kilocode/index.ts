import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import {
  buildStandardCommand,
  createFileDropPlugin,
  homeConfigRoot,
  npmDependency,
} from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { createNativeAcpBehavior } from '../../helpers/acp-stdio';
import { icon } from './icon';
import { KILOCODE_PLUGIN_CONTENT } from './plugin-file';

const KILOCODE_PLUGIN_PATH = 'plugin/emdash-notifications.js';

// Kilo session ids match `^ses.*` (inherited from its OpenCode base). The guard keeps the Emdash
// conversation id, which stands in until the plugin reports a native id, out of `--session`.
const validateSessionId = (id: string) => id.startsWith('ses');

export const plugin = definePlugin(
  {
    id: 'kilocode',
    name: 'Kilocode',
    description:
      'Kilo AI coding assistant with multiple modes, broad model support, and checkpoint-based workflows.',
    websiteUrl: 'https://kilo.ai/docs/cli',
  },
  {
    acp: {
      kind: 'supported',
    },
    autoApprove: {
      kind: 'supported',
    },
    hooks: {
      kind: 'plugin',
      scope: 'global',
      supportedEvents: ['notification', 'stop', 'session'],
    },
    hostDependency: npmDependency({
      id: 'kilocode',
      package: '@kilocode/cli',
      binaryNames: ['kilo'],
    }),
    plugins: {
      kind: 'file-drop',
      scope: 'global',
    },
    prompt: {
      kind: 'argv',
      // `kilo <positional>` is interpreted as the project directory and gets
      // realpath()'d, which throws ENAMETOOLONG on large prompts (ENG-1546).
      // The interactive TUI accepts the initial prompt via `--prompt` instead.
      flag: '--prompt',
    },
    sessions: {
      kind: 'resumable',
    },
  },
  { icon }
);

export const provider = registerPluginBehavior(plugin, {
  acp: createNativeAcpBehavior(() => ({
    args: ['acp'],
  })),
  prompt: {
    buildCommand: (ctx) =>
      buildStandardCommand(ctx, {
        autoApproveFlag: '--auto',
        initialPromptFlag: '--prompt',
        // `kilo --session <id>` reopens that session; a bare `--continue` reopens the latest one
        // of the folder, whichever conversation it belongs to.
        resumeFlag: '--session',
        sessionIdFlag: '--session',
        sessionIdOnResumeOnly: true,
        resumeWithoutSessionFlag: '--continue',
        validateSessionId,
      }),
  },
  sessions: { validateSessionId },
  plugins: createFileDropPlugin({
    resolveConfigRoot: homeConfigRoot('.kilo'),
    relativePath: KILOCODE_PLUGIN_PATH,
    content: KILOCODE_PLUGIN_CONTENT,
  }),
});
