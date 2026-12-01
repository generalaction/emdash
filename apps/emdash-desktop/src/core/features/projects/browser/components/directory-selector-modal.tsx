import { hostRef } from '@emdash/core/primitives/host/api';
import { Button, Dialog, Field, Input } from '@emdash/ui/react/primitives';
import { useQuery } from '@tanstack/react-query';
import { CloudOff, Loader2, PlugIcon, SettingsIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { settingsViewDef } from '@core/features/settings/contributions/views';
import { useModalController } from '@core/manifests/browser/modal-api';
import { ConfirmButton } from '@core/primitives/keybindings/browser/confirm-button';
import { defineModal } from '@core/primitives/modals/react';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';
import type {
  ExplicitRecoveryCause,
  HostAvailabilityState,
  HostPreparingPhase,
} from '@core/services/hosts/api';
import { getHostsClient as getDefaultHostsClient } from '@core/services/hosts/api/client';
import {
  ProjectDirectoryPicker,
  type ProjectDirectoryPickerClient,
} from './add-project-modal/project-directory-picker';
import {
  useRemoteHostAvailability,
  type DirectoryHostsClient,
} from './add-project-modal/use-remote-host-availability';

const CONNECTION_START_TIMEOUT_MS = 3_000;

export interface DirectorySelectorModalProps {
  connectionId: string;
  machineName?: string;
  initialPath?: string;
  ensureDefaultRoot?: boolean;
  getProjectsClient(): Promise<ProjectDirectoryPickerClient>;
  getHostsClient?: () => Promise<DirectoryHostsClient>;
  onOpenMachineSettings?: () => void;
}

export function DirectorySelectorModal(props: DirectorySelectorModalProps) {
  return <RemoteDirectorySelector key={props.connectionId} {...props} />;
}

function RemoteDirectorySelector({
  connectionId,
  machineName,
  initialPath = '',
  ensureDefaultRoot = false,
  getProjectsClient,
  getHostsClient,
  onOpenMachineSettings,
}: DirectorySelectorModalProps) {
  const modal = useModalController('directorySelectorModal');
  const { navigate } = useNavigate();
  const [selectedPathOverride, setSelectedPathOverride] = useState<string | null>(null);
  const [isRequestingConnect, setIsRequestingConnect] = useState(false);
  const [awaitingConnectionStart, setAwaitingConnectionStart] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const availabilityState = useRemoteHostAvailability(connectionId, getHostsClient);
  const availability = availabilityState.status === 'live' ? availabilityState.value : undefined;
  const availabilityRef = useRef(availability);
  availabilityRef.current = availability;
  const isHostReady = availability?.kind === 'ready';
  const readyGeneration = availability?.kind === 'ready' ? availability.generation : null;
  const machineLabel = machineName?.trim() || 'the remote machine';

  const requestConnect = async (cause: ExplicitRecoveryCause) => {
    setIsRequestingConnect(true);
    setConnectError(null);
    try {
      const client = await (getHostsClient ?? getDefaultHostsClient)();
      await client.requestReady({
        host: hostRef('remote', connectionId),
        cause,
      });
      if (mountedRef.current && isIdle(availabilityRef.current)) {
        setAwaitingConnectionStart(true);
      }
    } catch (error) {
      if (mountedRef.current) {
        setAwaitingConnectionStart(false);
        setConnectError(errorMessage(error));
      }
    } finally {
      if (mountedRef.current) {
        setIsRequestingConnect(false);
      }
    }
  };

  useEffect(() => {
    if (availability?.kind === 'ready') setConnectError(null);
    if (!isIdle(availability)) setAwaitingConnectionStart(false);
  }, [availability]);

  useEffect(() => {
    if (!awaitingConnectionStart) return;
    const timeout = window.setTimeout(() => {
      setAwaitingConnectionStart(false);
      setConnectError('The machine has not started connecting.');
    }, CONNECTION_START_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [awaitingConnectionStart]);

  const homeQuery = useQuery({
    queryKey: ['projectHostHomeDir', { type: 'ssh', connectionId, readyGeneration }],
    queryFn: async () =>
      (await getProjectsClient()).getHostHomeDir({
        type: 'ssh',
        connectionId,
      }),
    enabled: isHostReady,
  });
  const ensureDefaultRootQuery = useQuery({
    queryKey: ['ensureProjectDefaultRepositoriesRoot', connectionId, readyGeneration],
    queryFn: async () =>
      (await getProjectsClient()).ensureDefaultRepositoriesRoot({
        type: 'ssh',
        connectionId,
      }),
    enabled: ensureDefaultRoot && isHostReady,
  });
  const pickerInitialPath =
    ensureDefaultRoot && ensureDefaultRootQuery.data?.success
      ? ensureDefaultRootQuery.data.data
      : initialPath || homeQuery.data || '';
  const selectedPath = selectedPathOverride ?? pickerInitialPath;
  const canSelect = isHostReady && selectedPath.trim().length > 0;
  const isPreparingPicker = isHostReady && ensureDefaultRoot && ensureDefaultRootQuery.isPending;

  const isConnecting =
    !isHostReady &&
    !connectError &&
    (availabilityState.isLoading ||
      isRequestingConnect ||
      awaitingConnectionStart ||
      availability?.kind === 'preparing');

  const handleOpenMachineSettings = () => {
    modal.dismiss();
    if (onOpenMachineSettings) {
      onOpenMachineSettings();
      return;
    }
    navigate(settingsViewDef({ tab: 'connections', detail: [connectionId] }));
  };

  const renderHostStatus = () => {
    if (isConnecting) {
      const progressTitle =
        availability?.kind === 'preparing'
          ? preparingTitle(availability.phase, machineLabel)
          : availabilityState.isLoading && !isRequestingConnect && !awaitingConnectionStart
            ? `Checking connection to ${machineLabel}...`
            : `Connecting to ${machineLabel}...`;
      return (
        <div
          role="status"
          className="flex items-start gap-3 rounded-md border border-border bg-background-1 p-3 text-sm"
        >
          <Loader2
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 animate-spin text-foreground-muted motion-reduce:animate-none"
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <p className="font-medium text-foreground">{progressTitle}</p>
            <p className="text-xs text-foreground-muted">
              The directory browser will load automatically once the machine is connected.
            </p>
          </div>
        </div>
      );
    }

    const issueMessage =
      connectError ??
      (availability?.kind === 'unavailable' ? availability.issue?.message : undefined) ??
      (availabilityState.status === 'error' ? errorMessage(availabilityState.error) : undefined);
    const hasIssue = Boolean(issueMessage);
    const title = hasIssue
      ? `Could not connect to ${machineLabel}`
      : `${machineLabel} is not connected`;
    const detail = hasIssue
      ? `${issueMessage} Click Retry below, or open Settings → Machines to press Connect or check the SSH configuration.`
      : `Connect ${machineLabel} before browsing remote directories. Click Connect below, or press Connect in Settings → Machines.`;

    return (
      <div className="flex flex-col gap-3 rounded-md border border-foreground-warning/30 bg-background-warning p-3 text-sm">
        <div className="flex items-start gap-3">
          <CloudOff aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-foreground-warning" />
          <div role={hasIssue ? 'alert' : 'status'} className="flex min-w-0 flex-1 flex-col gap-1">
            <p className="font-medium text-foreground">{title}</p>
            <p className="text-xs text-foreground-muted">{detail}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 pl-7">
          <Button
            type="button"
            size="xs"
            variant="primary"
            onClick={() => void requestConnect(hasIssue ? 'retry' : 'connect')}
          >
            <PlugIcon className="size-3.5" />
            {hasIssue ? 'Retry' : 'Connect'}
          </Button>
          <Button type="button" size="xs" variant="secondary" onClick={handleOpenMachineSettings}>
            <SettingsIcon className="size-3.5" />
            Open Machines
          </Button>
        </div>
      </div>
    );
  };

  return (
    <>
      <Dialog.Header>
        <Dialog.Title>Select Remote Directory</Dialog.Title>
      </Dialog.Header>
      <Dialog.Body className="gap-4">
        {/* Initial-focus target: keeps the modal from auto-focusing the path input. */}
        <div data-autofocus tabIndex={-1} className="flex flex-col gap-4 outline-none">
          {!isHostReady ? (
            renderHostStatus()
          ) : isPreparingPicker ? (
            <div className="rounded-md border border-border bg-background-1 p-3 text-sm text-foreground-muted">
              Preparing folder browser...
            </div>
          ) : (
            <ProjectDirectoryPicker
              key={readyGeneration}
              strategy="ssh"
              connectionId={connectionId}
              // Remounts start where the user left off, not at the initial
              // folder: selectedPath tracks every navigation/selection.
              initialPath={selectedPath}
              homePath={homeQuery.data ?? ''}
              homePending={homeQuery.isPending}
              homeError={homeQuery.error}
              value={selectedPath}
              getProjectsClient={getProjectsClient}
              onSelect={setSelectedPathOverride}
            />
          )}
          <Field.Root>
            <Field.Label>Path</Field.Label>
            <Input
              value={selectedPath}
              placeholder="/home/user/project"
              spellCheck={false}
              onChange={(event) => setSelectedPathOverride(event.target.value)}
            />
          </Field.Root>
        </div>
      </Dialog.Body>
      <Dialog.Footer>
        <Button variant="secondary" onClick={modal.dismiss}>
          Cancel
        </Button>
        <ConfirmButton
          variant="primary"
          type="button"
          disabled={!canSelect}
          onClick={() => modal.complete({ path: selectedPath })}
        >
          Select
        </ConfirmButton>
      </Dialog.Footer>
    </>
  );
}

function isIdle(availability: HostAvailabilityState | undefined): boolean {
  return (
    availability?.kind === 'suspended' ||
    (availability?.kind === 'unavailable' &&
      availability.recovery === 'eligible' &&
      !availability.issue)
  );
}

function preparingTitle(phase: HostPreparingPhase, machineLabel: string): string {
  switch (phase) {
    case 'connecting':
      return `Connecting to ${machineLabel}...`;
    case 'provisioning':
      return `Preparing workspace server on ${machineLabel}...`;
    case 'handshaking':
      return `Connecting to workspace server on ${machineLabel}...`;
    case 'checking':
      return `Checking connection to ${machineLabel}...`;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const directorySelectorModal = defineModal<{ path: string }>()({
  id: 'directorySelectorModal',
  component: DirectorySelectorModal,
  size: 'lg',
});
