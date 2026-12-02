import { hostRef } from '@emdash/core/primitives/host/api';
import type { MachineStatusKind } from '@emdash/ui/react/components';
import { useRemoteModelState } from '@core/primitives/wire/browser/use-remote-model-state';
import { hostsContract, type HostAvailabilityState } from '@core/services/hosts/api';
import {
  getHostAvailabilityRemote,
  resetHostAvailabilityRemoteForTests,
} from '@core/services/hosts/api/client';
import { deriveMachineStatusKind } from './components/machine-status-kind';

export function useMachineStatusKind({
  machineId,
}: {
  machineId: string | undefined;
}): MachineStatusKind {
  const availability = useMachineAvailability(machineId);
  return deriveMachineStatusKind({ availability });
}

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

export async function resetMachineAvailabilityForTests(): Promise<void> {
  await resetHostAvailabilityRemoteForTests();
}
