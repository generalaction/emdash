import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { buildStandardCommand } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { icon } from './icon';

const installScript = 'curl -fsSL https://acli.atlassian.com/plugins/rovodev/install | bash';

export const plugin = definePlugin(
  {
    id: 'rovo',
    name: 'Rovo Dev',
    description:
      'Atlassian Rovo CLI integrates terminal assistance with Jira, Confluence, and Bitbucket workflows.',
    websiteUrl:
      'https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta',
  },
  {
    autoApprove: {
      kind: 'supported',
    },
    hostDependency: {
      id: 'rovo',
      binaryNames: ['rovo'],
      installCommands: {
        macos: [{ method: 'curl', command: installScript, recommended: true }],
        linux: [{ method: 'curl', command: installScript, recommended: true }],
      },
      updates: {
        kind: 'none',
      },
    },
    prompt: {
      kind: 'pty-only',
    },
    sessions: {
      kind: 'stateless',
    },
  },
  { icon }
);

export const provider = registerPluginBehavior(plugin, {
  prompt: {
    // `rovo run <message>` answers once without the TUI and exits, so the TUI opens empty.
    buildCommand: (ctx) =>
      buildStandardCommand(ctx, {
        defaultArgs: ['run'],
        autoApproveFlag: '--yolo',
      }),
  },
});
