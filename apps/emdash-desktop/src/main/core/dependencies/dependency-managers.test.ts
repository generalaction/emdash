import { ok } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { expect, it, vi } from 'vitest';
import { ensureAgentDependenciesProbed } from './dependency-managers';

it('shares overlapping explicit refreshes and allows a later retry after failure', async () => {
  const first = deferred<never>();
  const mutate = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(ok({}));
  const manager = { snapshot: { mutate } } as never;
  const one = ensureAgentDependenciesProbed(manager);
  const two = ensureAgentDependenciesProbed(manager);
  expect(one).toBe(two);
  expect(mutate).toHaveBeenCalledOnce();
  const assertion = expect(one).rejects.toThrow('probe failed');
  first.reject(new Error('probe failed'));
  await assertion;
  await ensureAgentDependenciesProbed(manager);
  expect(mutate).toHaveBeenCalledTimes(2);
});
