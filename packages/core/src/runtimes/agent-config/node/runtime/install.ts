import type { AgentConfigEntry, AgentConfigList } from '#runtimes/agent-config/api';
import type { AgentConfigAgentsModel } from '#runtimes/agent-config/node/state/live-models';
import { publishStructural } from '@emdash/wire/state';
import type { AgentConfigRuntimeDeps } from './types';

export class AgentInstallManager {

  private list: AgentConfigList = {};

  constructor(
    private readonly deps: AgentConfigRuntimeDeps,
    private readonly agentsModel: AgentConfigAgentsModel
  ) {
    this.seedProviders();
  }

  updateAuth(providerId: string, auth: AgentConfigEntry['auth']): void {
    const current = this.entry(providerId);
    this.publish({
      ...this.list,
      [providerId]: { ...current, auth },
    });
  }

  getAuth(providerId: string): AgentConfigEntry['auth'] {
    return this.entry(providerId).auth;
  }

  private seedProviders(): void {
    const list: AgentConfigList = {};
    for (const provider of this.deps.agentHost.getAll()) {
      const id = provider.metadata.id;
      list[id] = {
        providerId: id,
        name: provider.metadata.name,
        auth: { status: { kind: 'unknown' }, login: null },
      };
    }
    this.publish(list);
  }

  private entry(providerId: string): AgentConfigEntry {
    const existing = this.list[providerId];
    if (existing) return existing;
    return {
      providerId,
      name: providerId,
      auth: { status: { kind: 'unknown' }, login: null },
    };
  }

  private publish(list: AgentConfigList): void {
    this.list = list;
    publishStructural(this.agentsModel.states.list, list);
  }
}
