import type { ContractClient } from '@emdash/wire/rpc';
import type { ProjectConfigState, WorkspaceRegistryContract } from '../api';

/** Reviews and approves whatever team commands the project root currently has, as a user would. */
export async function approveCurrentTeamConfig(
  registry: Pick<
    ContractClient<WorkspaceRegistryContract>,
    'getProjectConfig' | 'approveTeamConfig'
  >,
  workspaceId: string
): Promise<ProjectConfigState> {
  const reviewed = await registry.getProjectConfig({ workspaceId });
  if (!reviewed.success) throw new Error(`getProjectConfig failed: ${reviewed.error.type}`);
  const digest = reviewed.data.teamConfig?.digest;
  if (!digest) return reviewed.data;
  const approved = await registry.approveTeamConfig({ workspaceId, digest });
  if (!approved.success) throw new Error(`approveTeamConfig failed: ${approved.error.type}`);
  return approved.data;
}
