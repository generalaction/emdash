import { runsTeamCommands } from '@emdash/core/primitives/emdash-config/api';
import type { ProjectConfigState } from '@emdash/core/runtimes/workspace-registry/api';

/**
 * Why the commands in a project's `.emdash.json` are being skipped, or null when nothing is.
 * `host-outdated`: the Host is older than protocol 13.7 and cannot record an approval.
 */
export type TeamConfigBlock = 'approval-required' | 'host-outdated';

export function teamConfigBlock(
  config: Pick<ProjectConfigState, 'resolved' | 'teamConfig'>
): TeamConfigBlock | null {
  if (config.teamConfig) {
    return config.teamConfig.status === 'pending' ? 'approval-required' : null;
  }
  return runsTeamCommands(config.resolved) ? 'host-outdated' : null;
}
