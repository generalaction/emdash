import { ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import type { GitCheckout } from './git-checkout';
import { CheckoutResource } from './checkout-resource';

describe('CheckoutResource mutation settlement', () => {
  it('push success survives a head refresh failure', async () => {
    const refreshError = new Error('head refresh failed');
    const refresh = vi.fn().mockRejectedValue(refreshError);
    const invalidate = vi.fn();
    const repositoryInvalidate = vi.fn();
    const onError = vi.fn();
    const commands = {
      push: vi.fn().mockResolvedValue(ok({ output: '' })),
    } as unknown as GitCheckout;
    const repository = {
      execute: (run: () => Promise<unknown>) => run(),
      invalidate: repositoryInvalidate,
    };
    const resource = Object.create(CheckoutResource.prototype) as CheckoutResource;
    Object.assign(resource as unknown as Record<string, unknown>, {
      commands,
      repository,
      disposed: false,
      identity: { checkoutRoot: '/workspace' },
      states: { head: { refresh }, status: { refresh: vi.fn() } },
      onError,
      invalidate,
    });

    await expect(resource.push({}, {})).resolves.toEqual({ success: true, data: { output: '' } });
    expect(onError).toHaveBeenCalledWith(
      'observe head after mutation in /workspace',
      refreshError
    );
    expect(invalidate).toHaveBeenCalledWith('head');
    expect(repositoryInvalidate).toHaveBeenCalledWith('refs');
  });
});
