import type { InstallMethod } from '@emdash/core/services/host-dependencies/api';
import { SettingsCard } from '@emdash/ui/react/patterns';
import { Box, Button, Field, Heading } from '@emdash/ui/react/primitives';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import type { MachineSystemDependencyStatus } from '@core/features/machines/api';
import { SudoRetryPanel } from '@core/primitives/agents/browser/SudoRetryPanel';
import type { DependencyOperationFailure } from '@core/primitives/host-dependencies/browser/use-dependency-operation-failures';
import type { SystemDependenciesStore } from '../machines-store';
import { useSystemDependencies } from '../use-system-dependencies';

type MachineDependencyCardsProps = {
  machineId?: string;
  machinesStore: SystemDependenciesStore;
};

export function MachineDependencyCards({ machineId, machinesStore }: MachineDependencyCardsProps) {
  const {
    data,
    error,
    install,
    installAll,
    installFailures,
    dismissInstallFailure,
    installingIds,
    isInstalling,
    isLoading,
  } = useSystemDependencies(machineId, true, machinesStore);

  const dependencies = useMemo(
    () => [...(data ?? [])].sort((left, right) => left.name.localeCompare(right.name)),
    [data]
  );

  const systemDependencies = dependencies.filter(
    (dependency) => dependency.group !== 'language-server'
  );
  const languageServers = dependencies.filter(
    (dependency) => dependency.group === 'language-server'
  );
  const bundledServers = languageServers.filter((server) => server.bundled);
  const installedServers = languageServers.filter(
    (server) => !server.bundled && server.status === 'available'
  );
  const optionalServers = languageServers.filter(
    (server) => !server.bundled && server.status !== 'available'
  );
  const installableMissingDependencies = systemDependencies.filter(
    (dependency) => dependency.status !== 'available' && dependency.installOptions.length > 0
  );
  const isInstallingSystemDependency = systemDependencies.some((dependency) =>
    installingIds.has(dependency.id)
  );
  const canInstallAll = installableMissingDependencies.length > 0 && !isInstalling;
  const rowActions = {
    installingIds,
    installFailures,
    onInstall: install,
    onDismissFailure: dismissInstallFailure,
  };

  return (
    <>
      <DependencyCard
        title="System dependencies"
        description="Host tools used by Emdash and coding-agent workflows."
        isLoading={isLoading}
        error={error}
        action={
          <Button
            type="button"
            variant="primary"
            size="xs"
            aria-label="Install all system dependencies"
            disabled={!canInstallAll}
            onClick={() => void installAll(installableMissingDependencies)}
          >
            {isInstallingSystemDependency ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              'Install all'
            )}
          </Button>
        }
      >
        <DependencySection
          title="Required"
          emptyMessage="No required dependencies."
          dependencies={systemDependencies.filter((dependency) => dependency.group === 'required')}
          {...rowActions}
        />
        <DependencySection
          title="Recommended"
          emptyMessage="No recommended dependencies."
          dependencies={systemDependencies.filter(
            (dependency) => dependency.group === 'recommended'
          )}
          {...rowActions}
        />
      </DependencyCard>
      <DependencyCard
        title="Language servers"
        description="Code navigation and diagnostics for workspaces on this machine."
        isLoading={isLoading}
        error={error}
      >
        <DependencySection
          title="On this machine"
          emptyMessage="No language servers available."
          dependencies={[...bundledServers, ...installedServers]}
          {...rowActions}
        />
        <DependencySection
          title="Available to install"
          emptyMessage="No optional language servers to install."
          dependencies={optionalServers}
          {...rowActions}
        />
      </DependencyCard>
    </>
  );
}

function DependencyCard({
  title,
  description,
  action,
  isLoading,
  error,
  children,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  isLoading: boolean;
  error: Error | null;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <SettingsCard>
        <div className="flex items-center gap-2">
          <Field.Root>
            <Field.Label>{title}</Field.Label>
            <Field.Description>{description}</Field.Description>
          </Field.Root>
          {action}
        </div>
        <div className="mt-4 flex flex-col gap-4">
          {isLoading ? (
            <div className="p-4 text-sm text-foreground-muted">Checking {title.toLowerCase()}…</div>
          ) : error ? (
            <div className="text-destructive p-4 text-sm">
              Failed to load {title.toLowerCase()}: {error.message}
            </div>
          ) : (
            children
          )}
        </div>
      </SettingsCard>
    </section>
  );
}

function DependencySection({
  title,
  emptyMessage,
  dependencies,
  installingIds,
  installFailures,
  onInstall,
  onDismissFailure,
}: {
  title: string;
  emptyMessage: string;
  dependencies: MachineSystemDependencyStatus[];
  installingIds: Set<string>;
  installFailures: Record<string, DependencyOperationFailure>;
  onInstall: (dependencyId: string, method?: InstallMethod, elevate?: boolean) => void;
  onDismissFailure: (dependencyId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <Heading level={4} tone="muted">
        {title}
      </Heading>
      {dependencies.length === 0 ? (
        <div className="p-4 text-sm text-foreground-muted">{emptyMessage}</div>
      ) : (
        <Box surface="sunken" borderRadius="md" padding="3">
          <div className="divide-y divide-border">
            {dependencies.map((dependency) => (
              <SystemDependencyRow
                key={dependency.id}
                dependency={dependency}
                installing={installingIds.has(dependency.id)}
                failure={installFailures[dependency.id] ?? null}
                onInstall={() => {
                  const option =
                    dependency.installOptions.find((candidate) => candidate.recommended) ??
                    dependency.installOptions[0];
                  onInstall(dependency.id, option?.method);
                }}
                onRetry={(method) => onInstall(dependency.id, method, true)}
                onDismissFailure={() => onDismissFailure(dependency.id)}
              />
            ))}
          </div>
        </Box>
      )}
    </div>
  );
}

function SystemDependencyRow({
  dependency,
  installing,
  failure,
  onInstall,
  onRetry,
  onDismissFailure,
}: {
  dependency: MachineSystemDependencyStatus;
  installing: boolean;
  failure: DependencyOperationFailure | null;
  onInstall: () => void;
  onRetry: (method?: InstallMethod) => void;
  onDismissFailure: () => void;
}) {
  const available = dependency.status === 'available';
  const canInstall = !available && dependency.installOptions.length > 0;

  return (
    <div className="space-y-2 py-1.5">
      <div className="flex h-10 min-w-0 items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs">{dependency.name}</div>
        </div>
        {dependency.bundled ? (
          <span className="shrink-0 text-xs text-foreground-muted">Bundled</span>
        ) : available ? (
          <CheckCircle2
            role="img"
            aria-label="Installed"
            className="size-4 shrink-0 text-foreground-success"
          />
        ) : canInstall ? (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            aria-label={`Install ${dependency.name}`}
            disabled={installing}
            onClick={onInstall}
          >
            {installing ? <Loader2 className="size-3.5 animate-spin" /> : 'Install'}
          </Button>
        ) : (
          <span className="shrink-0 text-xs text-foreground-muted">Not found</span>
        )}
      </div>
      {failure && !dependency.bundled ? (
        <SudoRetryPanel
          error={failure.error}
          dependencyName={dependency.name}
          isRetrying={installing}
          onRetry={() => onRetry(failure.method)}
          onDismiss={onDismissFailure}
        />
      ) : null}
    </div>
  );
}
