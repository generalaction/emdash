import type { VerifiedConnection } from '../../capabilities/auth';
import { err, ok, type Result } from '@emdash/shared';
import { createTrelloClient as createClient } from 'trello.js';
import { parseCredentials } from '../../helpers/credentials';
import { toIntegrationError } from '../../helpers/error';
import type { IntegrationCredentials } from '../../host';
import type { IntegrationError } from '../../types';
import {
  type TrelloClient,
  type TrelloCredentials,
  trelloCredentialsSchema,
} from './types';

export function readTrelloCredentials(
  credentials: IntegrationCredentials
): Result<TrelloCredentials, IntegrationError> {
  return parseCredentials(trelloCredentialsSchema, credentials);
}

export function createTrelloClient(credentials: TrelloCredentials): TrelloClient {
  return createClient({
    apiKey: credentials.apiKey,
    apiToken: credentials.apiToken,
    skipParsing: true,
  });
}

export async function verifyTrelloCredentials(
  rawCredentials: IntegrationCredentials
): Promise<Result<VerifiedConnection<TrelloCredentials>, IntegrationError>> {
  const credentials = readTrelloCredentials(rawCredentials);
  if (!credentials.success) return err(credentials.error);
  const client = createTrelloClient(credentials.data);
  try {
    const me = await client.members.getMember({
      id: 'me',
      fields: ['fullName', 'username'],
    });
    return ok({
      ...(me.id ? { account: { id: me.id, ...(me.username ? { login: me.username } : {}) } } : {}),
      displayName: me.fullName ?? me.username,
      displayDetail:
        me.fullName && me.username && me.fullName !== me.username ? `@${me.username}` : undefined,
      credentials: {
        apiKey: credentials.data.apiKey,
        apiToken: credentials.data.apiToken,
      },
    });
  } catch (error) {
    return err(mapTrelloError(error, 'Trello'));
  }
}

export function mapTrelloError(
  error: unknown,
  fallback = 'Trello request failed.'
): IntegrationError {
  if (error instanceof Error) {
    const status = /^Request failed:\s*(\d{3})/.exec(error.message)?.[1];
    if (status) {
      const statusError = Object.assign(new Error(`Trello request failed with HTTP ${status}.`), {
        status: Number(status),
      });
      return toIntegrationError(statusError, 'Trello', fallback);
    }
  }

  return toIntegrationError(error, 'Trello', fallback);
}
