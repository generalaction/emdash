import type {
  IntegrationAuthDescriptor,
  IntegrationCredentials,
  IntegrationPluginDefinition,
} from '@emdash/plugins/integrations';
import { defineContract, eventStream, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import type { IssueProviderCapabilities } from '@core/primitives/issue-providers/api';
import type { ProviderAccountsByProvider } from '@core/primitives/provider-accounts/api';

export type IntegrationProviderDescriptor = {
  id: string;
  name: string;
  description: string;
  websiteUrl: string;
  features: string[];
  disconnectCredentialLabel?: string;
  issueCapabilities: IssueProviderCapabilities;
  auth: IntegrationAuthDescriptor;
  icon: IntegrationPluginDefinition['assets']['icon'];
};

type ConnectResult =
  | { success: true; accountId: string; displayName?: string; displayDetail?: string }
  | { success: false; error: string };
type DisconnectResult = { success: boolean; error?: string };
export type DeviceFlowStartResult =
  | {
      success: true;
      flowId: string;
      userCode: string;
      verificationUri: string;
      verificationUriComplete?: string;
      /** Seconds until the user code expires. */
      expiresIn: number;
    }
  | { success: false; error: string };
export type DeviceFlowCompleteResult =
  | {
      success: true;
      accountId: string;
      displayName?: string;
      login?: string;
      avatarUrl?: string;
    }
  | { success: false; error: string; cancelled?: boolean };

export type IntegrationAccountInventory = {
  accounts: ProviderAccountsByProvider;
  errors: Partial<Record<string, 'malformed-stored-connection' | 'unavailable'>>;
};

export type IntegrationConnectOptions = {
  accountId?: string;
  displayName?: string;
  authMethodId?: string;
};

export const integrationsDomain = 'integrations' as const;

export const integrationsContract = defineContract({
  listProviders: procedure({
    input: z.void(),
    output: z.array(z.custom<IntegrationProviderDescriptor>()),
  }),
  listAccounts: procedure({
    input: z.void(),
    output: z.custom<IntegrationAccountInventory>(),
  }),
  connect: procedure({
    input: z.object({
      integrationId: z.string(),
      credentials: z.custom<IntegrationCredentials>(),
      accountId: z.string().min(1).optional(),
      displayName: z.string().trim().min(1).optional(),
      authMethodId: z.string().trim().min(1).optional(),
    }),
    output: z.custom<ConnectResult>(),
  }),
  disconnect: procedure({
    input: z.object({ integrationId: z.string(), accountId: z.string().min(1) }),
    output: z.custom<DisconnectResult>(),
  }),
  clearStoredConnection: procedure({
    input: z.object({ integrationId: z.string() }),
    output: z.custom<DisconnectResult>(),
  }),
  /** Starts OAuth device sign-in for an integration with an `oauth-device` method. */
  startDeviceFlow: procedure({
    input: z.object({
      integrationId: z.string(),
      /** Reconnect this account; sign-in as a different identity fails. */
      accountId: z.string().min(1).optional(),
    }),
    output: z.custom<DeviceFlowStartResult>(),
  }),
  /** Resolves when the user approves, denies, the code expires, or the flow is cancelled. */
  completeDeviceFlow: procedure({
    input: z.object({ flowId: z.string() }),
    output: z.custom<DeviceFlowCompleteResult>(),
  }),
  cancelDeviceFlow: procedure({
    input: z.object({ flowId: z.string() }),
    output: z.void(),
  }),
  setDefaultAccount: procedure({
    input: z.object({ integrationId: z.string(), accountId: z.string() }),
    output: z.custom<DisconnectResult>(),
  }),
  events: eventStream({
    key: z.void(),
    event: z.object({ type: z.literal('accounts-changed'), providerId: z.string() }),
  }),
});
