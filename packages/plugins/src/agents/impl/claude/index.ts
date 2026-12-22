import {
  definePlugin,
  registerPluginBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';
import {
  buildStandardCommand,
  envConfigRoot,
  homebrewOption,
  passthroughMcpAdapter,
} from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import { connectStdioAcp } from '../../helpers/acp-stdio';
import { resolveAdapterAsset } from '../../helpers/adapter-assets';
import { enrichClaudeUpdate, forgetAgentTitles } from './acp-transform';
import { claudeAdapter } from './adapter';
import { claudeAuthStatus } from './auth';
import { deliverOverCliFlags } from './cli-delivery';
import { buildClaudeHookConfig } from './hooks';
import { icon } from './icon';
import { buildClaudeTrustBehavior } from './trust';
import { probeClaudeUsage } from './usage';

export const plugin = definePlugin(
  {
    id: 'claude',
    name: 'Claude Code',
    description:
      'CLI that uses Anthropic Claude for code edits, explanations, and structured refactors in the terminal.',
    websiteUrl: 'https://code.claude.com/docs/en/quickstart',
  },
  {
    usageLimits: { kind: 'supported' },
    acp: {
      kind: 'supported',
    },
    autoApprove: {
      kind: 'supported',
    },
    auth: {
      kind: 'supported',
      methods: [
        {
          kind: 'cli-login',
          id: 'claude-login',
          name: 'Sign in with Claude Code',
          args: ['auth', 'login'],
          description: 'Open the Claude Code CLI sign-in flow in a terminal.',
        },
        {
          kind: 'api-key',
          id: 'anthropic-api-key',
          name: 'Use an Anthropic API key',
          envVars: [{ name: 'ANTHROPIC_API_KEY', label: 'Anthropic API key' }],
          helpUrl: 'https://docs.anthropic.com/en/api/admin-api/apikeys/get-api-key',
        },
      ],
    },
    models: {
      kind: 'selectable',
      modelOptions: {
        'opus[1m]': {
          name: 'Opus 5.5',
          description: 'Opus 5.5 with 1M context · Best for everyday, complex tasks',
          modelFeatures: { intelligence: 5, speed: 2 },
        },
        'claude-fable-5-1[1m]': {
          name: 'Fable 5.1',
          description: 'Most capable for your hardest and longest-running tasks',
          modelFeatures: { intelligence: 4, speed: 3 },
        },
        sonnet: {
          name: 'Sonnet 5',
          description: 'Efficient for routine tasks',
          modelFeatures: { intelligence: 4, speed: 4 },
        },
        haiku: {
          name: 'Haiku 4.5',
          description: 'Fastest for quick answers',
          modelFeatures: { intelligence: 3, speed: 5 },
        },
      },
    },
    hooks: {
      kind: 'config',
      scope: 'global',
      supportedEvents: ['start', 'notification', 'stop', 'session'],
    },
    hostDependency: {
      id: 'claude',
      binaryNames: ['claude'],
      installCommands: {
        macos: [
          {
            method: 'curl',
            command: 'curl -fsSL https://claude.ai/install.sh | bash',
            uninstallCommand: 'claude uninstall',
            recommended: true,
          },
          homebrewOption({ formula: 'claude-code', cask: true }),
        ],
        linux: [
          {
            method: 'curl',
            command: 'curl -fsSL https://claude.ai/install.sh | bash',
            uninstallCommand: 'claude uninstall',
          },
        ],
        windows: [
          {
            method: 'curl',
            command:
              'curl -fsSL https://claude.ai/install.cmd -o install.cmd && install.cmd && del install.cmd',
            uninstallCommand: 'claude uninstall',
          },
          {
            method: 'winget',
            command: 'winget install Anthropic.ClaudeCode',
            updateCommand: 'winget upgrade Anthropic.ClaudeCode',
            uninstallCommand: 'winget uninstall Anthropic.ClaudeCode',
          },
        ],
      },
      updateCommand: {
        kind: 'self',
        args: ['install', 'latest'],
      },
    },
    mcp: {
      kind: 'supported',
      scope: 'global',
      supportedTransports: ['stdio', 'http'],
    },
    prompt: {
      kind: 'argv',
      flag: '',
    },
    sessions: {
      kind: 'resumable',
    },
    trust: {
      kind: 'supported',
    },
  },
  { icon }
);

export const provider = registerPluginBehavior(plugin, {
  usageLimits: { probe: probeClaudeUsage },
  acp: {
    buildSpawn: (ctx) => ({
      // Run the adapter as plain Node inside the Electron binary.
      command: process.execPath,
      args: [resolveAdapterAsset(claudeAdapter)],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        // Point the adapter's Claude Agent SDK at the host-installed claude
        // binary instead of the SDK's auto-downloaded native binary.
        CLAUDE_CODE_EXECUTABLE: ctx.cli,
      },
    }),
    connect: (io, toClient) => {
      return deliverOverCliFlags(connectStdioAcp(io, toClient));
    },
    // claude-agent-acp deletes only this session when its CLI exits. Other
    // internal errors leave the session usable and must not interrupt its queue.
    isPromptSessionTerminated: (error) =>
      error instanceof Error &&
      'code' in error &&
      error.code === -32603 &&
      error.message ===
        'Internal error: The Claude Agent process exited unexpectedly. Please start a new session.',
    enrich: enrichClaudeUpdate,
    forgetSession: forgetAgentTitles,
    // claude-agent-acp starts a session without a configured `defaultMode` in `auto`, where
    // Claude acts without asking. Emdash starts those new chats in Manual (`default`)
    // instead; a mode picked in Emdash or set in Claude's settings is kept.
    newSessionDefaults: [{ id: 'mode', from: 'auto', to: 'default' }],
  },
  auth: {
    checkStatus: claudeAuthStatus,
  },
  prompt: {
    buildCommand: (ctx) =>
      buildStandardCommand(ctx, {
        autoApproveFlag: '--dangerously-skip-permissions',
        initialPromptFlag: '',
        resumeFlag: '--resume',
        sessionIdFlag: '--session-id',
        modelFlag: '--model',
      }),
  },
  hooks: buildClaudeHookConfig(),
  // `.claude.json` lives in CLAUDE_CONFIG_DIR when set, otherwise in the home directory.
  mcp: {
    ...passthroughMcpAdapter('.claude.json'),
    resolveConfigRoot: envConfigRoot('CLAUDE_CONFIG_DIR', ''),
  },
  trust: buildClaudeTrustBehavior(),
});
