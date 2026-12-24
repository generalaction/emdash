import { hostRef } from '@emdash/core/primitives/host/api';
import { ok } from '@emdash/shared';
import { WireError } from '@emdash/wire/rpc';
import { describe, expect, it, vi } from 'vitest';
import { createLifecycleScriptsWireController } from './lifecycle-scripts-wire-controller';

describe('lifecycle scripts start', () => {
  const start = (runScript: () => Promise<unknown>) =>
    createLifecycleScriptsWireController({
      runtimes: { client: vi.fn(async () => ok({ workspaceRegistry: { runScript } })) } as never,
      workspaceIdentity: {
        resolve: async (workspaceId) => ({
          workspaceId,
          host: hostRef('remote', 'ssh-1'),
          path: '/repo',
        }),
      },
    }).call('start', { workspaceId: 'w', script: 'run', provenance: 'manual' });

  it('reports a call the connection refused as a typed error with its message', async () => {
    await expect(
      start(() =>
        Promise.reject(new WireError('CONTRACT_MISMATCH', 'Update it', { delivery: 'not-sent' }))
      )
    ).resolves.toEqual({
      success: false,
      error: { type: 'script-not-configured', message: 'Update it' },
    });
  });

  it('does not hide other failures', async () => {
    await expect(
      start(() => Promise.reject(new WireError('DISCONNECTED', 'gone')))
    ).rejects.toMatchObject({ code: 'DISCONNECTED' });
  });
});
