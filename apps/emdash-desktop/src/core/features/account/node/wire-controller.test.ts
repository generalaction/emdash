import { err, ok } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { createTestWire } from '@emdash/wire/testing';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import { accountContract } from '../api';
import type { EmdashAccountService } from './services/emdash-account-service';
import { createAccountWireController } from './wire-controller';

function setup(service: Partial<EmdashAccountService>) {
  const logger = { error: vi.fn(), warn: vi.fn() };
  const capture = vi.fn();
  const wire = createTestWire(
    accountContract,
    createAccountWireController(service as EmdashAccountService, {
      logger: logger as unknown as Logger,
      telemetry: { capture } as unknown as TelemetryService,
    })
  );
  onTestFinished(() => wire.dispose());
  return { client: wire.client, logger, capture };
}

it('reports a failed session read instead of a signed-out session', async () => {
  const { client, logger } = setup({
    getSession: async () => err({ type: 'session_persistence_failed', message: 'database locked' }),
  });

  await expect(client.getSession()).rejects.toThrow();
  expect(logger.error).toHaveBeenCalled();
});

it('passes on that the provider account was not connected during sign-in', async () => {
  const user = { userId: 'u1', username: 'test', avatarUrl: '', email: '' };
  const { client, logger, capture } = setup({
    signIn: async () => ok({ user, providerTokenWarning: 'secure storage failed' }),
  });

  await expect(client.signIn({})).resolves.toEqual({
    success: true,
    user,
    providerTokenWarning: 'secure storage failed',
  });
  expect(capture).toHaveBeenCalledWith('user_signed_in');
  expect(logger.warn).toHaveBeenCalled();
});
