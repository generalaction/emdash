import { createPluginRegistry } from '@emdash/shared/plugins';
import { describe, expect, it } from 'vitest';
import type { CLIAgentPluginProvider } from '#services/agent-plugins/api/plugins';
import { agentConfigWorkerSpec, type AgentConfigWorkerSpecInput } from './worker-spec';

describe('agentConfigWorkerSpec', () => {
  it('forwards the environment to the agent-config spec', () => {
    const env = { PATH: '/usr/bin' };
    const [, options] = agentConfigWorkerSpec({
      pluginRegistry: createPluginRegistry<CLIAgentPluginProvider>(),
      executable: '/w/agent-config.mjs',
      env,
      dependencies: {} as AgentConfigWorkerSpecInput['dependencies'],
    });
    expect(options.env).toBe(env);
  });
});
