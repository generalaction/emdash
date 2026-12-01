import { hostRef } from '@emdash/core/primitives/host/api';
import { createScope } from '@emdash/shared/concurrency';
import { expect, it, vi } from 'vitest';
import type { SshConnectionManager } from '@core/primitives/ssh/api/node/ssh-connection-manager';
import { createHostService } from './host-service';
import { HostStateModel } from './state-model';

it('guides users to Machines when a runtime call arrives before readiness', async () => {
  const scope = createScope({ label: 'host-service-test' });
  const stateModel = new HostStateModel();
  const establish = vi.fn(async () => {
    throw new Error('An immediate runtime request must not open SSH');
  });
  const host = hostRef('remote', 'ssh-offline');
  const entry = createHostService({
    scope,
    host,
    stateModel,
    ssh: {
      manager: { getProxy: () => undefined } as unknown as SshConnectionManager,
      control: {
        readIntent: async () => false,
        writeIntent: async () => {},
        establish,
        reset: () => {},
        probe: async () => {},
      },
    },
    nextGeneration: () => 1,
    onReady: () => {},
  });

  try {
    await expect(entry.service.runtime.client({ waitForReady: false })).rejects.toMatchObject({
      type: 'host-unavailable',
      reason: 'runtime-unavailable',
      host,
      message: expect.stringContaining('Settings → Machines'),
    });
    expect(establish).not.toHaveBeenCalled();
  } finally {
    await scope.dispose();
    stateModel.dispose();
  }
});
