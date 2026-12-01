import type { ContractClient } from '@emdash/wire/rpc';
import { remote, type RemoteModel } from '@emdash/wire/state';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { hostsContract, hostsDomain } from './contract';

export type HostsClient = ContractClient<typeof hostsContract>;

let availabilityRemotePromise: Promise<RemoteModel<typeof hostsContract.availability>> | undefined;

export function getHostsClient(): Promise<HostsClient> {
  return domainClient<HostsClient>(hostsDomain, hostsContract);
}

export function getHostAvailabilityRemote(): Promise<
  RemoteModel<typeof hostsContract.availability>
> {
  if (!availabilityRemotePromise) {
    const pending = getHostsClient().then((client) =>
      remote(hostsContract.availability, client.availability, {
        lingerMs: 15_000,
      })
    );
    availabilityRemotePromise = pending;
    void pending.catch(() => {
      if (availabilityRemotePromise === pending) availabilityRemotePromise = undefined;
    });
  }
  return availabilityRemotePromise;
}

export async function resetHostAvailabilityRemoteForTests(): Promise<void> {
  const pending = availabilityRemotePromise;
  availabilityRemotePromise = undefined;
  const remoteModel = await pending?.catch(() => undefined);
  await remoteModel?.dispose();
}
