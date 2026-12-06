import { describe, expect, it } from 'vitest';
import { readAgentEnvPassthrough } from './agent-env-passthrough';

describe('readAgentEnvPassthrough', () => {
  it('returns the names stored in host settings', async () => {
    const names = await readAgentEnvPassthrough({
      get: async () => ({
        success: true,
        data: { settings: { agentEnvPassthrough: ['LINEAR_PAT'] }, parseError: false },
      }),
    });

    expect(names).toEqual(['LINEAR_PAT']);
  });

  it('returns no names when the setting is unset', async () => {
    const names = await readAgentEnvPassthrough({
      get: async () => ({ success: true, data: { settings: {}, parseError: false } }),
    });

    expect(names).toEqual([]);
  });

  it('returns no names when host settings cannot be read', async () => {
    await expect(
      readAgentEnvPassthrough({ get: async () => ({ success: false }) })
    ).resolves.toEqual([]);
    await expect(
      readAgentEnvPassthrough({
        get: async () => {
          throw new Error('worker gone');
        },
      })
    ).resolves.toEqual([]);
  });
});
