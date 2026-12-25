import { LOCAL_HOST_REF, hostRef } from '@emdash/core/primitives/host/api';
import { describe, expect, it, vi } from 'vitest';
import type { Hosts } from './hosts';
import { hostSupportsLsp } from './lsp-capability';

const remote = hostRef('remote', 'remote-host');
function hosts(minor?: number) {
  return {
    get: vi.fn(() => ({
      runtime: {
        client: async () => ({
          currentHandshake: () => (minor === undefined ? undefined : { agreedMinor: minor }),
        }),
      },
    })),
  };
}
describe('language services version gate', () => {
  it('uses local services without a remote handshake', async () => {
    const registry = hosts();
    expect(await hostSupportsLsp(LOCAL_HOST_REF, registry as unknown as Hosts)).toBe(true);
    expect(registry.get).not.toHaveBeenCalled();
  });
  it('supports connected protocol 12 hosts', async () => {
    expect(await hostSupportsLsp(remote, hosts(0) as unknown as Hosts)).toBe(true);
  });
  it('requires a completed remote handshake', async () => {
    expect(await hostSupportsLsp(remote, hosts() as unknown as Hosts)).toBe(false);
  });
  it('rejects missing remote hosts', async () => {
    expect(await hostSupportsLsp(remote, { get: () => undefined } as unknown as Hosts)).toBe(false);
  });
});
