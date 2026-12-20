import { PageLayout, SettingsCard } from '@emdash/ui/react/patterns';
import { useMemo } from 'react';
import { HostSettingsCard } from '../components/host-settings-card';
import { MachineDependencyCards } from '../components/machine-dependency-cards';
import { ResourceUtilizationRow } from '../components/machine-resources';
import { createSystemDependenciesStore } from '../machines-store';
import { useMachineMetrics } from '../use-machine-metrics';

export function SystemSettingsPage() {
  const metrics = useMachineMetrics(undefined, true);
  const systemDependenciesStore = useMemo(() => createSystemDependenciesStore(), []);

  return (
    <div className="space-y-8 pb-4">
      <PageLayout.Header
        sticky
        title="System"
        description="Monitor local host resources and required system dependencies."
      />
      <SettingsCard>
        <ResourceUtilizationRow metrics={metrics} />
      </SettingsCard>
      <HostSettingsCard />
      <MachineDependencyCards machinesStore={systemDependenciesStore} />
    </div>
  );
}
