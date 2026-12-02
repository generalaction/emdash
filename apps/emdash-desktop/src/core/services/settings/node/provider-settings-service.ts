import { pluginRegistry } from '@emdash/plugins/agents';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { OverrideSettings } from './override-settings';
import {
  migrateProviderConfigOverrides,
  migrateProviderConfigToHostDependencyStore,
  type HostDependencySelectionStore,
} from './provider-config-migrations';
import { providerConfigDefaults, providerCustomConfigEntrySchema } from './provider-config-schema';

export type ProviderOverrideSettings = OverrideSettings<ProviderCustomConfig>;

export function createProviderOverrideSettings(db: AppDb): ProviderOverrideSettings {
  return new OverrideSettings<ProviderCustomConfig>(
    db,
    'providerConfigs',
    () => providerConfigDefaults,
    providerCustomConfigEntrySchema,
    migrateProviderConfigOverrides
  );
}

export async function runProviderSettingsMigration(
  providerOverrideSettings: ProviderOverrideSettings,
  hostDependencyStore: HostDependencySelectionStore
): Promise<void> {
  const raw = await providerOverrideSettings.getRawOverrides();
  await migrateProviderConfigToHostDependencyStore(raw, hostDependencyStore);
  providerOverrideSettings.invalidateCache();
}

/** A provider's Settings env, as the spawn path reads it; undefined when none is set. */
export async function readProviderEnv(settings: ProviderOverrideSettings, providerId: string) {
  const env = (await settings.getItem(providerId))?.env;
  return env && Object.keys(env).length > 0 ? env : undefined;
}

/** Settings envs of only the providers whose MCP config root follows the env (Claude today). */
export async function readMcpProviderEnvs(settings: ProviderOverrideSettings) {
  const envs: Record<string, Record<string, string>> = {};
  for (const [id, config] of Object.entries(await settings.getAll())) {
    const mcp = pluginRegistry.get(id)?.behavior.mcp;
    if (mcp?.resolveConfigRoot && config.env && Object.keys(config.env).length > 0) {
      envs[id] = config.env;
    }
  }
  return envs;
}
