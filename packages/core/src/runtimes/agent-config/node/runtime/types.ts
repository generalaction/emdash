import type { Scope } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import type { AgentPluginHost } from '#services/agent-plugins/api/plugins';
import type { PtySpawner } from '#services/pty/api';

export interface AgentConfigRuntimeDeps {
  scope: Scope;
  agentHost: AgentPluginHost;
  ptySpawner: PtySpawner;
  logger: Logger;
  platform?: NodeJS.Platform;
}
