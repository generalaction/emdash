import { hostRef } from '@emdash/core/primitives/host/api';
import { remote, type RemoteModel } from '@emdash/wire/state';
import { useMemo } from 'react';
import {
  useRemoteModelState,
  type UseRemoteModelStateResult,
} from '@core/primitives/wire/browser/use-remote-model-state';
import { hostsContract, type HostAvailabilityState } from '@core/services/hosts/api';
import { getHostsClient, type HostsClient } from '@core/services/hosts/api/client';

export type DirectoryHostsClient = Pick<HostsClient, 'availability' | 'requestReady'>;

let defaultAvailabilityRemotePromise:
  | Promise<RemoteModel<typeof hostsContract.availability>>
  | undefined;

const customAvailabilityRemotes = new WeakMap<
  () => Promise<DirectoryHostsClient>,
  Promise<RemoteModel<typeof hostsContract.availability>>
>();

function getDefaultAvailabilityRemote(): Promise<RemoteModel<typeof hostsContract.availability>> {
  defaultAvailabilityRemotePromise ??= getHostsClient().then((client) =>
    remote(hostsContract.availability, client.availability, {
      lingerMs: 15_000,
    })
  );
  return defaultAvailabilityRemotePromise;
}

function getAvailabilityRemoteFor(
  getClient: (() => Promise<DirectoryHostsClient>) | undefined
): () => Promise<RemoteModel<typeof hostsContract.availability>> {
  if (!getClient) return getDefaultAvailabilityRemote;
  return () => {
    let existing = customAvailabilityRemotes.get(getClient);
    if (!existing) {
      existing = getClient().then((client) =>
        remote(hostsContract.availability, client.availability, {
          lingerMs: 15_000,
        })
      );
      customAvailabilityRemotes.set(getClient, existing);
    }
    return existing;
  };
}

export function useRemoteHostAvailability(
  connectionId: string | undefined,
  getClient?: () => Promise<DirectoryHostsClient>
): UseRemoteModelStateResult<HostAvailabilityState> {
  const getRemote = useMemo(() => getAvailabilityRemoteFor(getClient), [getClient]);
  return useRemoteModelState(
    hostsContract.availability,
    getRemote,
    { host: hostRef('remote', connectionId ?? 'unselected') },
    'state',
    { enabled: connectionId !== undefined }
  );
}
