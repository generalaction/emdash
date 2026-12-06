import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { buildOmhCommand } from './command';
import { icon } from './icon';

export const plugin = definePlugin(
  {
    id: 'omh',
    name: 'Oh My Hermes',
    description: 'Hermes workflow layer with its own interactive terminal frontend.',
    websiteUrl: 'https://github.com/rlaope/oh-my-hermes',
  },
  {
    hostDependency: {
      id: 'omh',
      binaryNames: ['omh'],
      installCommands: {},
      installDocs: 'https://github.com/rlaope/oh-my-hermes#installation',
    },
    prompt: { kind: 'pty-only' },
    sessions: { kind: 'resumable' },
  },
  { icon }
);

export const provider = registerPluginBehavior(plugin, {
  prompt: { buildCommand: buildOmhCommand },
});
