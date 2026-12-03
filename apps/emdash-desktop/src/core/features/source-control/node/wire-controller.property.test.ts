/**
 * Property test: source-control checkout calls run on the workspace's own host.
 *
 * Law: for every workspace (local or on any remote host, any checkout path), a checkout
 * procedure resolves the runtime client of exactly that workspace's host and passes the
 * workspace's path as the checkout, never the local machine's for a remote workspace.
 *
 * Guards:
 * - 9d20de8a9c fix(git): route git operations through SSH for workspace provider tasks (#1558).
 */
import { hostRef, LOCAL_HOST_REF, type HostRef } from '@emdash/core/primitives/host/api';
import { ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { createSourceControlWireController } from './wire-controller';

const host: fc.Arbitrary<HostRef> = fc.oneof(
  fc.constant(LOCAL_HOST_REF),
  fc.stringMatching(/^[a-z0-9-]{1,8}$/).map((id) => hostRef('remote', `ssh-${id}`))
);
const checkoutPath = fc
  .array(fc.stringMatching(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,5}$/), { minLength: 1, maxLength: 3 })
  .map((parts) => `/${parts.join('/')}`);

describe('source-control checkout routing', () => {
  it('runs every checkout call on the workspace host and path', async () => {
    await fc.assert(
      fc.asyncProperty(host, checkoutPath, async (workspaceHost, path) => {
        const identity = { projectId: 'p', workspaceId: 'w', host: workspaceHost, path };
        const getLog = vi.fn(async () => ok({ commits: [], totalCount: 0 }));
        const client = vi.fn(async () => ok({ git: { checkout: { getLog } } }));
        const controller = createSourceControlWireController({
          runtimes: { client } as never,
          workspaceIdentity: {
            resolve: vi.fn(async () => identity),
            resolveProject: vi.fn(async () => identity),
          },
          projects: { requireAttached: vi.fn(() => ok({} as never)) },
          mintOperationCredentials: vi.fn(async () => undefined),
        });
        await controller.call('checkout.getLog', { workspaceId: 'w' });
        expect(client.mock.calls).toEqual([[workspaceHost]]);
        expect(getLog).toHaveBeenCalledWith({ checkout: hostPathFromNative(path) }, {});
      })
    );
  });
});
