import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { buildStandardCommand } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { icon } from './icon';

export const plugin = definePlugin(
  {
    id: 'trae',
    name: 'Trae Agent',
    description:
      "ByteDance's open-source software engineering agent CLI with multi-provider LLM support.",
    websiteUrl: 'https://github.com/bytedance/trae-agent',
  },
  {
    hostDependency: {
      id: 'trae',
      binaryNames: ['trae-cli'],
      // Trae Agent is not published to a package registry; it installs from a clone with
      // `uv sync --all-extras`, which uses the repo's lockfile.
      installDocs: 'https://github.com/bytedance/trae-agent#-installation',
    },
    prompt: {
      // `trae-cli interactive` takes no task argument, and `trae-cli run <task>` exits when the
      // task ends, so the TUI opens without an initial prompt.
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
    buildCommand: (ctx) =>
      buildStandardCommand(ctx, {
        defaultArgs: ['interactive'],
        modelFlag: '--model',
      }),
  },
});
