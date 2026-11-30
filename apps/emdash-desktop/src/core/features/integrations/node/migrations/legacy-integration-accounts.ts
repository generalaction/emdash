import type { IntegrationCredentials } from '@emdash/plugins/integrations';
import { eq } from 'drizzle-orm';
import type { AppDb } from '@core/services/app-db/node/db';
import { kv } from '@core/services/app-db/node/schema';
import type {
  ProviderAccount,
  ProviderAccountStore,
} from '@core/services/provider-accounts/api/provider-account-store';
import type { LegacyAccountImports } from '@core/services/provider-accounts/node/migrations/legacy-account-imports';

const LEGACY_SECRET_KEYS = {
  linear: 'emdash-linear-token',
  jira: 'emdash-jira-token',
  gitlab: 'emdash-gitlab-token',
  forgejo: 'emdash-forgejo-token',
  plane: 'emdash-plane-token',
  plain: 'emdash-plain-token',
  featurebase: 'emdash-featurebase-token',
  asana: 'emdash-asana-token',
  monday: 'emdash-monday-credentials',
  trello: 'emdash-trello-credentials',
} as const;

const LEGACY_CONFIG_KEYS: Partial<Record<string, string>> = {
  jira: 'jira:creds',
  gitlab: 'gitlab:connection',
  forgejo: 'forgejo:connection',
  plane: 'plane:connection',
};

export class MalformedLegacyConnectionError extends Error {
  constructor() {
    super('Stored connection data is malformed.');
  }
}

/** Released single-account integrations used this ID; existing project pins retain it. */
export const DEFAULT_INTEGRATION_ACCOUNT_ID = 'default';

export type LegacySecretStore = {
  getSecret(key: string): Promise<string | null>;
  deleteSecret(key: string): Promise<void>;
};

function readString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Import completion is durable and independent of retryable source cleanup. */
export class LegacyIntegrationAccountsMigration {
  constructor(
    private readonly db: AppDb,
    private readonly accounts: ProviderAccountStore,
    private readonly secrets: LegacySecretStore,
    private readonly imports: LegacyAccountImports
  ) {}

  async run(integrationId: string): Promise<void> {
    if (!Object.hasOwn(LEGACY_SECRET_KEYS, integrationId)) return;
    await this.imports.run(
      `integration-account-import:${integrationId}`,
      async (store) => {
        if (await this.accounts.isConfigured(integrationId)) return 'cleanup';
        const credentials = await this.readLegacyCredentials(integrationId);
        if (!credentials) return 'complete';
        await store.upsertAccount({
          providerId: integrationId,
          accountId: DEFAULT_INTEGRATION_ACCOUNT_ID,
          secret: JSON.stringify(credentials),
          meta: {},
        });
        return 'cleanup';
      },
      () => this.clearLegacyCredentials(integrationId)
    );
  }

  /** Recheck the source so a stale recovery action cannot delete valid credentials. */
  async discard(integrationId: string): Promise<boolean> {
    if (!Object.hasOwn(LEGACY_CONFIG_KEYS, integrationId)) return false;
    try {
      this.readLegacyConfig(integrationId);
      return false;
    } catch (error) {
      if (!(error instanceof MalformedLegacyConnectionError)) throw error;
    }
    await this.clearLegacyCredentials(integrationId);
    return true;
  }

  private readLegacyConfig(integrationId: string): Record<string, unknown> | null {
    const key = LEGACY_CONFIG_KEYS[integrationId];
    if (!key) return null;
    const row = this.db.select().from(kv).where(eq(kv.key, key)).get();
    if (!row) return null;
    let config: unknown;
    try {
      config = JSON.parse(row.value);
    } catch {
      throw new MalformedLegacyConnectionError();
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new MalformedLegacyConnectionError();
    }
    return config as Record<string, unknown>;
  }

  private async readLegacyCredentials(
    integrationId: string
  ): Promise<IntegrationCredentials | null> {
    switch (integrationId) {
      case 'linear': {
        const apiKey = readString(await this.secrets.getSecret(LEGACY_SECRET_KEYS.linear));
        return apiKey ? { apiKey } : null;
      }
      case 'jira': {
        const creds = this.readLegacyConfig(integrationId);
        const rawToken = await this.secrets.getSecret(LEGACY_SECRET_KEYS.jira);
        const apiToken = readString(rawToken);
        const siteUrl = readString(creds?.siteUrl);
        const email = readString(creds?.email);
        return apiToken && siteUrl && email ? { siteUrl, email, apiToken } : null;
      }
      case 'gitlab': {
        const connection = this.readLegacyConfig(integrationId);
        const rawToken = await this.secrets.getSecret(LEGACY_SECRET_KEYS.gitlab);
        const apiToken = readString(rawToken);
        const instanceUrl = readString(connection?.instanceUrl);
        return apiToken && instanceUrl ? { instanceUrl, apiToken } : null;
      }
      case 'forgejo': {
        const connection = this.readLegacyConfig(integrationId);
        const rawToken = await this.secrets.getSecret(LEGACY_SECRET_KEYS.forgejo);
        const apiToken = readString(rawToken);
        const instanceUrl = readString(connection?.instanceUrl);
        return apiToken && instanceUrl ? { instanceUrl, apiToken } : null;
      }
      case 'plane': {
        const connection = this.readLegacyConfig(integrationId);
        const rawKey = await this.secrets.getSecret(LEGACY_SECRET_KEYS.plane);
        const apiKey = readString(rawKey);
        const apiBaseUrl = readString(connection?.apiBaseUrl);
        const workspaceSlug = readString(connection?.workspaceSlug);
        return apiKey && apiBaseUrl && workspaceSlug ? { apiBaseUrl, workspaceSlug, apiKey } : null;
      }
      case 'plain': {
        const apiKey = readString(await this.secrets.getSecret(LEGACY_SECRET_KEYS.plain));
        return apiKey ? { apiKey } : null;
      }
      case 'featurebase': {
        const apiKey = readString(await this.secrets.getSecret(LEGACY_SECRET_KEYS.featurebase));
        return apiKey ? { apiKey } : null;
      }
      case 'asana': {
        const accessToken = readString(await this.secrets.getSecret(LEGACY_SECRET_KEYS.asana));
        return accessToken ? { accessToken } : null;
      }
      case 'monday': {
        const raw = await this.secrets.getSecret(LEGACY_SECRET_KEYS.monday);
        const parsed = raw ? parseJson(raw) : null;
        if (!parsed || typeof parsed !== 'object') return null;
        const candidate = parsed as Record<string, unknown>;
        const apiToken = readString(candidate.token) ?? readString(candidate.apiToken);
        if (!apiToken) return null;
        return { apiToken };
      }
      case 'trello': {
        const raw = await this.secrets.getSecret(LEGACY_SECRET_KEYS.trello);
        const parsed = raw ? parseJson(raw) : null;
        if (!parsed || typeof parsed !== 'object') return null;
        const candidate = parsed as Record<string, unknown>;
        const apiKey = readString(candidate.apiKey);
        const apiToken = readString(candidate.token) ?? readString(candidate.apiToken);
        if (!apiKey || !apiToken) return null;
        return {
          apiKey,
          apiToken,
        };
      }
      default:
        return null;
    }
  }

  private async clearLegacyCredentials(integrationId: string): Promise<void> {
    const secretKey = LEGACY_SECRET_KEYS[integrationId as keyof typeof LEGACY_SECRET_KEYS];
    if (!secretKey) return;
    // Keep the malformed config recoverable if deleting the secret fails.
    await this.secrets.deleteSecret(secretKey);
    const configKey = LEGACY_CONFIG_KEYS[integrationId];
    if (configKey) this.db.delete(kv).where(eq(kv.key, configKey)).run();
  }
}

/** Adopt a released single-account row only after proving it is the same identity. */
export async function findMatchingLegacyAccount(
  integrationId: string,
  accounts: ProviderAccountStore,
  readCredentials: (accountId: string) => Promise<IntegrationCredentials | null>,
  matches: (credentials: IntegrationCredentials) => Promise<boolean>
): Promise<ProviderAccount | null> {
  const account = await accounts.getAccount(integrationId, DEFAULT_INTEGRATION_ACCOUNT_ID);
  if (!account || account.meta?.providerAccountId) return null;
  const credentials = await readCredentials(account.accountId);
  // Verification can outlive removal. Never adopt a row that disappeared while it ran.
  return credentials && (await matches(credentials))
    ? accounts.getAccount(integrationId, account.accountId)
    : null;
}
