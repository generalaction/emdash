import { hostRef } from '@emdash/core/primitives/host/api';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
import { hostsContract, type HostAvailabilityState } from '@core/services/hosts/api';
import { getHostAvailabilityRemote } from '@core/services/hosts/api/client';

export function useMachineAvailability(
  machineId: string | undefined
): HostAvailabilityState | undefined {
  const availability = useRemoteModelState(
    hostsContract.availability,
    getHostAvailabilityRemote,
    { host: hostRef('remote', machineId ?? 'unselected') },
    'state',
    { enabled: machineId !== undefined }
  );

  return availability.value;
}
