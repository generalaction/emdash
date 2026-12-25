import { Button, MicroLabel, Sheet } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { hostRefFromConnectionId } from '@core/features/agents/api/browser/client';
import { useAgentSettings } from '@core/features/agents/api/browser/use-agent-settings';
import { useAgents } from '@core/features/agents/api/browser/use-agents';
import {
  AgentHooksSection,
  AgentTrustSection,
} from '@core/features/settings/browser/agents-page/AgentIntegrationSection';
import {
  AgentMcpSection,
  useManageMcpSettingsNavigation,
} from '@core/features/settings/browser/agents-page/AgentMcpSection';
import { AgentSheetHeaderSection } from '@core/features/settings/browser/agents-page/AgentSheetHeaderSection';
import { InstalledAgentContent } from '@core/features/settings/browser/agents-page/InstalledAgentContent';
import { InstallSection } from '@core/features/settings/contributions/browser/agents-page/InstallSection';

interface AgentDetailSheetProps {
  agentId: string | null;
  connectionId?: string;
  onManageMcp?: () => void;
  onClose: () => void;
}

const AgentDetailSheetContent = observer(function AgentDetailSheetContent({
  agentId,
  connectionId,
  onManageMcp,
  onClose,
}: {
  agentId: string;
  connectionId?: string;
  onManageMcp?: () => void;
  onClose: () => void;
}) {
  const host = hostRefFromConnectionId(connectionId);
  const { data: agents } = useAgents(host);
  const agentPayload = agents?.find((a) => a.id === agentId);

  const {
    value: storedConfig,
    isOverridden,
    isError,
    refetch,
    update,
    reset,
  } = useAgentSettings(agentId, host);
  const navigateToMcpSettings = useManageMcpSettingsNavigation();

  const isInstalled = agentPayload?.status === 'available';
  const isRemote = !!connectionId;
  const handleManageMcp = isRemote
    ? onManageMcp &&
      (() => {
        onClose();
        onManageMcp();
      })
    : navigateToMcpSettings;

  return (
    <>
      <Sheet.Header>
        <MicroLabel>{isInstalled ? 'Agent Settings' : 'Install Agent'}</MicroLabel>
      </Sheet.Header>
      <div className="overflow-y-auto px-4">
        {agentPayload && (
          <div className="space-y-6">
            <AgentSheetHeaderSection agent={agentPayload} />
            <InstallSection
              agentId={agentId}
              connectionId={connectionId}
              agentPayload={agentPayload}
              installOptions={agentPayload.installOptions}
              installDocs={agentPayload.installDocs}
            />
            {isInstalled && <AgentHooksSection agent={agentPayload} host={host} />}
            {isInstalled && <AgentTrustSection agent={agentPayload} />}
            {isInstalled && (
              <AgentMcpSection agentId={agentId} host={host} onManage={handleManageMcp} />
            )}
          </div>
        )}
      </div>
      {/* Saving replaces the whole config, so nothing may be edited before it has been read. */}
      {isInstalled && !storedConfig && isError && (
        <div className="flex items-center justify-between gap-2 px-4 pt-4 text-xs text-foreground-muted">
          Could not load the advanced settings.
          <Button type="button" variant="secondary" size="xs" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      )}
      {isInstalled && storedConfig && (
        <InstalledAgentContent
          storedConfig={storedConfig}
          isOverridden={isOverridden}
          update={update}
          reset={reset}
        />
      )}
    </>
  );
});

export function AgentDetailSheet({
  agentId,
  connectionId,
  onManageMcp,
  onClose,
}: AgentDetailSheetProps) {
  return (
    <Sheet.Root open={agentId !== null} onOpenChange={(open) => !open && onClose()}>
      <Sheet.Content side="right" className="flex flex-col gap-0 p-0">
        {agentId && (
          <AgentDetailSheetContent
            agentId={agentId}
            connectionId={connectionId}
            onManageMcp={onManageMcp}
            onClose={onClose}
          />
        )}
      </Sheet.Content>
    </Sheet.Root>
  );
}
