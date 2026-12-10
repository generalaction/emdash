import {
  BUNDLED_LANGUAGE_SERVER_MODULES,
  CORE_DEPENDENCIES,
  CORE_DEPENDENCY_GROUPS,
  type HostDependencySnapshot,
  type HostDependencyView,
} from '@emdash/core/services/host-dependencies/api';
import type { MachineSystemDependencyStatus } from './contract';

const requiredCoreDependencyIds = new Set(
  CORE_DEPENDENCY_GROUPS.required.map((definition) => definition.id)
);
const languageServerDependencyIds = new Set(
  CORE_DEPENDENCY_GROUPS['language-server'].map((definition) => definition.id)
);
const systemDependencyOrder = CORE_DEPENDENCIES.map((definition) => definition.id);

export const systemDependencyIds = new Set(systemDependencyOrder);

export function mapSystemDependencySnapshot(
  snapshot: HostDependencySnapshot
): MachineSystemDependencyStatus[] {
  const dependencies = snapshot.dependencies;
  return systemDependencyOrder
    .map((id) => dependencies[id])
    .filter((view): view is HostDependencyView => !!view)
    .map(mapSystemDependencyView);
}

export function mapSystemDependencyView(view: HostDependencyView): MachineSystemDependencyStatus {
  const { id, name, installDocs } = view.definition;
  return {
    id,
    name,
    group: systemDependencyGroup(id),
    status: view.status,
    bundled:
      view.selection === null && view.status !== 'error' && BUNDLED_LANGUAGE_SERVER_MODULES.has(id),
    path: view.resolved?.path ?? null,
    ...(installDocs ? { installDocs } : {}),
    installOptions: view.installOptions,
  };
}

function systemDependencyGroup(id: string): MachineSystemDependencyStatus['group'] {
  if (requiredCoreDependencyIds.has(id)) return 'required';
  if (languageServerDependencyIds.has(id)) return 'language-server';
  return 'recommended';
}
