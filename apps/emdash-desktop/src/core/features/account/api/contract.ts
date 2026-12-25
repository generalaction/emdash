import { defineContract, procedure } from '@emdash/wire/rpc';
import { z } from 'zod';
import type { ProviderAccountIdentity } from '@core/primitives/provider-accounts/api';

type AccountUser = {
  userId: string;
  name?: string;
  username: string;
  avatarUrl: string;
  email: string;
};

type AccountSession = {
  user: AccountUser | null;
  isSignedIn: boolean;
  hasAccount: boolean;
};

type AccountResult = {
  success: boolean;
  user?: AccountUser;
  provider?: string;
  providerAccountStatus?: string;
  providerAccount?: ProviderAccountIdentity;
  /** Signed in to Emdash, but the provider account was not connected, for this reason. */
  providerTokenWarning?: string;
  code?: string;
  error?: string;
};

export const accountDomain = 'account' as const;

/**
 * Emdash accounts are created and signed into only with this provider. Other
 * providers can only be linked to a signed-in Emdash account.
 */
export const EMDASH_SIGN_IN_PROVIDER = { id: 'github', name: 'GitHub' } as const;

const providerInput = z.object({
  provider: z.string().optional(),
  /** Reconnect this integration account; a token for another identity is not saved. */
  accountId: z.string().min(1).optional(),
});

/**
 * These calls wait for the user to finish in the browser. The OAuth flow has its own, shorter
 * timeout (ACCOUNT_CONFIG.authServer.authTimeoutMs), which reports why it ended.
 */
const BROWSER_SIGN_IN_CALL_TIMEOUT_MS = 10 * 60_000;

export const accountContract = defineContract({
  getSession: procedure({ input: z.void(), output: z.custom<AccountSession>() }),
  signIn: procedure({
    input: providerInput,
    output: z.custom<AccountResult>(),
    callTimeoutMs: BROWSER_SIGN_IN_CALL_TIMEOUT_MS,
  }),
  linkProviderAccount: procedure({
    input: providerInput,
    output: z.custom<AccountResult>(),
    callTimeoutMs: BROWSER_SIGN_IN_CALL_TIMEOUT_MS,
  }),
  signOut: procedure({ input: z.void(), output: z.custom<AccountResult>() }),
  checkHealth: procedure({ input: z.void(), output: z.boolean() }),
});
