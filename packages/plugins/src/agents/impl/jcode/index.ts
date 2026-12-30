import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { buildStandardCommand } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { createNativeAcpBehavior } from '../../helpers/acp-stdio';
import { icon } from './icon';

const installScript = 'curl -fsSL https://jcode.sh/install | bash';

export const plugin = definePlugin(
  {
    id: 'jcode',
    name: 'jcode',
    description:
      'Fast terminal coding agent with a shared background server, multi-provider model routing, and session swarms.',
    websiteUrl: 'https://jcode.sh',
  },
  {
    acp: {
      kind: 'supported',
    },
    hostDependency: {
      id: 'jcode',
      binaryNames: ['jcode'],
      installCommands: {
        macos: [{ method: 'curl', command: installScript }],
        linux: [{ method: 'curl', command: installScript }],
      },
      updates: {
        kind: 'supported',
        releaseSource: {
          kind: 'none',
        },
        update: {
          kind: 'package-manager',
        },
      },
    },
    prompt: {
      // The interactive TUI takes no initial prompt argument; `jcode run` is one-shot.
      kind: 'pty-only',
    },
    sessions: {
      // jcode runs hooks in its shared background server, which keeps the env of the terminal
      // that started it, so a hook can report another task's EMDASH_PTY_ID. Without hooks there
      // is no captured session id for `--resume <id>`.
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
    buildCommand: (ctx) =>
      buildStandardCommand(ctx, {
        modelFlag: '--model',
      }),
  },
});
