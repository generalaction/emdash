import { err, ok, toSerializedError, type Result } from '@emdash/shared';
import {
  SESSION_EXPIRED_MESSAGE,
  type AccountAuthServerError,
  type AccountFeedbackSendError,
  type AccountLinkStartError,
  type AccountProviderTokenReadError,
  unknownErrorMessage,
} from '../account-errors';
import type { FeedbackSubmission } from '../account-types';
import { ACCOUNT_CONFIG } from '../config';
import { feedbackRequestError, feedbackResponseError } from './feedback-response';

/** Renewal runs on credential reads; the server may wait up to 10s for an account lock. */
const PROVIDER_TOKEN_TIMEOUT_MS = 30_000;
/** The server may take up to 30s to deliver feedback. */
const FEEDBACK_TIMEOUT_MS = 35_000;

export class AccountAuthServerClient {
  async startAccountLink(
    sessionToken: string,
    provider: string
  ): Promise<Result<string, AccountLinkStartError>> {
    const { baseUrl } = ACCOUNT_CONFIG.authServer;
    const query = new URLSearchParams({ provider_id: provider });
    let response: Response;

    try {
      response = await fetch(`${baseUrl}/api/v1/auth/electron/account-link/start?${query}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionToken}`,
        },
        signal: AbortSignal.timeout(ACCOUNT_CONFIG.authServer.authTimeoutMs),
      });
    } catch (error) {
      return err({
        type: 'auth_server_error',
        message: unknownErrorMessage(error, 'Account link start failed'),
        cause: toSerializedError(error),
      });
    }

    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      if (response.status === 401 || payload?.error === 'No active session') {
        return err({
          type: 'session_expired',
          message: SESSION_EXPIRED_MESSAGE,
        });
      }

      return err({
        type: 'auth_server_error',
        status: response.status,
        message: payload?.error || `Account link start failed (${response.status})`,
      } satisfies AccountAuthServerError);
    }

    let payload: { accountLinkState?: unknown };
    try {
      payload = (await response.json()) as { accountLinkState?: unknown };
    } catch (error) {
      return err({
        type: 'invalid_auth_response',
        message: 'Invalid account link start response',
        cause: toSerializedError(error),
      });
    }

    if (typeof payload.accountLinkState !== 'string' || payload.accountLinkState.length === 0) {
      return err({
        type: 'invalid_auth_response',
        message: 'Invalid account link start response: missing accountLinkState',
      });
    }

    return ok(payload.accountLinkState);
  }

  /**
   * Reads the current access token of a linked provider account. The server
   * refreshes it first when it is close to expiry.
   */
  async getProviderToken(
    sessionToken: string,
    provider: string,
    providerAccountId: string
  ): Promise<Result<unknown, AccountProviderTokenReadError>> {
    const { baseUrl } = ACCOUNT_CONFIG.authServer;
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/v1/auth/electron/provider-token`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ provider_id: provider, account_id: providerAccountId }),
        signal: AbortSignal.timeout(PROVIDER_TOKEN_TIMEOUT_MS),
      });
    } catch (error) {
      return err({
        type: 'auth_server_error',
        message: unknownErrorMessage(error, 'Provider token request failed'),
        cause: toSerializedError(error),
      });
    }

    if (response.status === 401) {
      return err({ type: 'session_expired', message: SESSION_EXPIRED_MESSAGE });
    }
    if (response.status === 404) {
      return err({
        type: 'provider_account_not_linked',
        provider,
        message: 'This account is no longer linked to your Emdash account.',
      });
    }
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { error?: string } | null;
      return err({
        type: 'auth_server_error',
        status: response.status,
        message: payload?.error || `Provider token request failed (${response.status})`,
      });
    }

    try {
      return ok(await response.json());
    } catch (error) {
      return err({
        type: 'invalid_auth_response',
        message: 'Invalid provider token response',
        cause: toSerializedError(error),
      });
    }
  }

  async submitFeedback(
    sessionToken: string,
    feedback: FeedbackSubmission
  ): Promise<Result<void, AccountFeedbackSendError>> {
    const { baseUrl } = ACCOUNT_CONFIG.authServer;
    const body = new FormData();
    body.append('content', feedback.content);
    feedback.files.forEach((file, index) => {
      const blob = new Blob([file.bytes.slice().buffer], {
        type: file.mimeType || 'application/octet-stream',
      });
      body.append(`file${index}`, blob, file.filename);
    });

    try {
      const response = await fetch(`${baseUrl}/api/v1/feedback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sessionToken}` },
        body,
        signal: AbortSignal.timeout(FEEDBACK_TIMEOUT_MS),
      });
      if (response.status === 401) {
        return err({ type: 'session_expired', message: SESSION_EXPIRED_MESSAGE });
      }
      const payload: unknown = await response.json().catch(() => null);
      const failure = feedbackResponseError(response.status, payload);
      return failure ? err(failure) : ok();
    } catch (error) {
      return err(feedbackRequestError(error));
    }
  }

  async checkHealth(): Promise<boolean> {
    const { baseUrl } = ACCOUNT_CONFIG.authServer;
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }
}
