import type { IntegrationCredentials } from '@emdash/plugins/integrations';
import { integrationPluginRegistry } from '@emdash/plugins/integrations';
import { log } from '@emdash/shared/logger';
import type { ProviderAccountsByProvider } from '@core/primitives/provider-accounts/api';
import { getProviderAccountService } from '@core/services/provider-accounts/node/provider-account-service';
import type { IntegrationAccountInventory, IntegrationConnectOptions } from '../api/contract';
import { integrationsEvents } from './event-host';
import { getIntegrationAccountStore } from './integration-account-store-instance';
import { getIntegrationConnectionService } from './integration-connection-service';
import { getIntegrationDeviceFlowService } from './integration-device-flow-service';
import { buildIntegrationProviderDescriptors } from './integration-payload-builder';
import { MalformedLegacyConnectionError } from './migrations/legacy-integration-accounts';

export const integrationOperations = {
  listProviders: async () => buildIntegrationProviderDescriptors(),

  listAccounts: async (): Promise<IntegrationAccountInventory> => {
    const service = getProviderAccountService();
    const providerIds = integrationPluginRegistry.getAll().map((plugin) => plugin.metadata.id);
    const results = await Promise.allSettled(
      providerIds.map(async (id) => service.listAccounts(id))
    );
    const accounts: ProviderAccountsByProvider = {};
    const errors: IntegrationAccountInventory['errors'] = {};
    for (const [index, result] of results.entries()) {
      const integrationId = providerIds[index]!;
      if (result.status === 'fulfilled') {
        if (result.value.length > 0) accounts[integrationId] = result.value;
      } else if (result.reason instanceof MalformedLegacyConnectionError) {
        log.warn('Failed to list integration accounts', {
          integrationId,
          reason: 'malformed-stored-connection',
        });
        errors[integrationId] = 'malformed-stored-connection';
      } else {
        throw result.reason;
      }
    }
    return { accounts, errors };
  },

  connect: async (
    integrationId: string,
    credentials: IntegrationCredentials,
    options?: IntegrationConnectOptions
  ) => {
    const plugin = integrationPluginRegistry.get(integrationId);
    if (!plugin?.capabilities.auth.methods.some((method) => method.kind === 'form')) {
      return { success: false as const, error: 'Use this integration’s sign-in flow to connect.' };
    }
    return getIntegrationConnectionService().connect(integrationId, credentials, options);
  },

  startDeviceFlow: (integrationId: string, accountId?: string) =>
    getIntegrationDeviceFlowService().start(integrationId, accountId),

  completeDeviceFlow: (flowId: string, signal?: AbortSignal) =>
    getIntegrationDeviceFlowService().complete(flowId, signal),

  cancelDeviceFlow: async (flowId: string) => {
    getIntegrationDeviceFlowService().cancel(flowId);
  },

  disconnect: async (integrationId: string, accountId: string) => {
    try {
      const service = getProviderAccountService();
      await service.removeAccount(integrationId, accountId);
      return { success: true };
    } catch (error) {
      log.error('Failed to remove integration account', { integrationId, accountId, error });
      return { success: false, error: 'Unable to remove credentials from secure storage.' };
    }
  },

  clearStoredConnection: async (integrationId: string) => {
    try {
      const removed = await getIntegrationAccountStore().clearBroken(integrationId);
      if (removed) {
        integrationsEvents.emit(undefined, { type: 'accounts-changed', providerId: integrationId });
      }
      return { success: true };
    } catch (error) {
      log.error('Failed to clear stored integration connection', { integrationId, error });
      return { success: false, error: 'Unable to remove stored connection data.' };
    }
  },

  setDefaultAccount: async (integrationId: string, accountId: string) => {
    try {
      const account = await getProviderAccountService().setDefaultAccount(integrationId, accountId);
      if (!account) return { success: false, error: 'Account not found.' };
      return { success: true };
    } catch (error) {
      log.error('Failed to set default integration account', { integrationId, accountId, error });
      return { success: false, error: 'Unable to update the default account.' };
    }
  },
};
