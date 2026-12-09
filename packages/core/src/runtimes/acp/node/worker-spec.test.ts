import { createPluginRegistry } from '@emdash/shared/plugins';
import { describe, expect, it } from 'vitest';
import type { CLIAgentPluginProvider } from '#services/agent-plugins/api/plugins';
import {
  ACP_CONNECTION_IDLE_TTL_MS,
  ACP_SESSION_IDLE_MS,
  ACP_SESSION_SWEEP_INTERVAL_MS,
  acpWorkerSpec,
  type AcpWorkerSpecInput,
} from './worker-spec';

describe('acpWorkerSpec', () => {
  it('bakes the session idle window and connection TTL into the config', () => {
    const env = { PATH: '/usr/bin' };
    const [component, options] = acpWorkerSpec({
      pluginRegistry: createPluginRegistry<CLIAgentPluginProvider>(),
      executable: '/w/acp.mjs',
      env,
      dependencies: {} as AcpWorkerSpecInput['dependencies'],
      intentsFilePath: '/data/acp-intents.json',
    });
    expect(component.id).toBe('acp');
    expect(options.name).toBe('acp');
    expect(options.env).toBe(env);
    expect(component.requirements).toHaveProperty('userEnv');
    expect(component.requirements).toHaveProperty('attachments');
    expect(options.supervision).toBeUndefined();
    expect(component.configSchema.parse(options.config)).toEqual({
      intentsFilePath: '/data/acp-intents.json',
      lifecycle: {
        session: { kind: 'idle-after', outputMs: ACP_SESSION_IDLE_MS },
        sweepIntervalMs: ACP_SESSION_SWEEP_INTERVAL_MS,
        connectionIdleTtlMs: ACP_CONNECTION_IDLE_TTL_MS,
      },
    });
    expect(ACP_SESSION_IDLE_MS).toBe(3 * 60_000);
    expect(ACP_SESSION_SWEEP_INTERVAL_MS).toBe(30_000);
    expect(ACP_CONNECTION_IDLE_TTL_MS).toBe(120_000);
  });
});
