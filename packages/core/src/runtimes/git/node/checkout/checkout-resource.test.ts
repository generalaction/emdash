import { ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import { CheckoutResource } from './checkout-resource';
import type { GitCheckout } from './git-checkout';

describe('CheckoutResource mutation settlement', () => {
  it('push success survives a head refresh failure', async () => {
    const made = makeResource('push');

    await expect(made.resource.push({}, {})).resolves.toEqual({
      success: true,
      data: { output: '' },
    });
    expect(made.onError).toHaveBeenCalledWith(
      'observe head after mutation in /workspace',
      made.refreshError
    );
    expect(made.invalidate).toHaveBeenCalledWith('head');
    expect(made.repositoryInvalidate).toHaveBeenCalledWith('refs');
  });

  it('publish success survives a head refresh failure', async () => {
    const made = makeResource('publish');

    await expect(made.resource.publish('origin', {})).resolves.toEqual({
      success: true,
      data: { output: '' },
    });
    expect(made.onError).toHaveBeenCalledWith(
      'observe head after mutation in /workspace',
      made.refreshError
    );
    expect(made.invalidate).toHaveBeenCalledWith('head');
    expect(made.repositoryInvalidate).toHaveBeenCalledWith('refs');
  });

  it.each(['stage', 'unstage'] as const)(
    '%s success survives a status refresh failure',
    async (operation) => {
      const made = makeResource(operation);
      const context = {
        input: { paths: ['selected.txt'] },
        mutationId: 'mutation-id',
        observed: vi.fn((_name: string, revision: Promise<unknown>) => revision),
      } as unknown as Parameters<CheckoutResource[typeof operation]>[0];

      const result =
        operation === 'stage'
          ? await made.resource.stage(context as Parameters<CheckoutResource['stage']>[0])
          : await made.resource.unstage(context as Parameters<CheckoutResource['unstage']>[0]);

      expect(result).toEqual({ success: true, data: undefined });
      expect(made.onError).toHaveBeenCalledWith(
        'observe status after mutation in /workspace',
        made.refreshError
      );
      expect(made.invalidate).toHaveBeenCalledWith('status');
    }
  );
});

function makeResource(commandName: 'push' | 'publish' | 'stage' | 'unstage') {
  const refreshError = new Error(`${commandName} refresh failed`);
  const headRefresh = vi.fn().mockRejectedValue(refreshError);
  const statusRefresh = vi.fn().mockRejectedValue(refreshError);
  const invalidate = vi.fn();
  const repositoryInvalidate = vi.fn();
  const onError = vi.fn();
  const commands = {
    push: vi.fn().mockResolvedValue(ok({ output: '' })),
    publish: vi.fn().mockResolvedValue(ok({ output: '' })),
    stage: vi.fn().mockResolvedValue(ok(undefined)),
    unstage: vi.fn().mockResolvedValue(ok(undefined)),
  } as unknown as GitCheckout;
  const repository = {
    execute: (run: () => Promise<unknown>) => run(),
    invalidate: repositoryInvalidate,
  };
  const fileContents = { invalidate: vi.fn() };
  const resource = Object.create(CheckoutResource.prototype) as CheckoutResource;
  Object.assign(resource as unknown as Record<string, unknown>, {
    commands,
    repository,
    disposed: false,
    identity: { checkoutRoot: '/workspace' },
    states: { head: { refresh: headRefresh }, status: { refresh: statusRefresh } },
    fileContents,
    onError,
    invalidate,
  });

  return { resource, refreshError, invalidate, repositoryInvalidate, onError };
}
