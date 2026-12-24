import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { buildStandardCommand } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { createNativeAcpBehavior } from '../../helpers/acp-stdio';
import { icon } from './icon';
import { rovoMcpAdapter } from './mcp';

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
    acp: {
      kind: 'supported',
    },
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
    mcp: {
      kind: 'supported',
      scope: 'global',
      supportedTransports: ['stdio', 'http'],
      // Rovo applies its own server review and disabled list when it loads the file.
      agentLoadsConfig: true,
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
  acp: createNativeAcpBehavior(() => ({
    args: ['acp'],
  })),
  prompt: {
    // `rovo run <message>` answers once without the TUI and exits, so the TUI opens empty.
    buildCommand: (ctx) =>
      buildStandardCommand(ctx, {
        defaultArgs: ['run'],
        autoApproveFlag: '--yolo',
        modelFlag: '--model',
      }),
  },
  mcp: rovoMcpAdapter(),
});
