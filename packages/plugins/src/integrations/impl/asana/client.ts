import type { VerifiedConnection } from '../../capabilities/auth';
import { err, ok, type Result } from '@emdash/shared';
import { ApiClient, TasksApi, UsersApi } from 'asana';
import { parseCredentials } from '../../helpers/credentials';
import { toIntegrationError } from '../../helpers/error';
import type { IntegrationCredentials } from '../../host';
import type { IntegrationError } from '../../types';
import {
  type AsanaClient,
  type AsanaCredentials,
  asanaCredentialsSchema,
  type AsanaResponse,
  type AsanaUser,
} from './types';

export const USER_OPT_FIELDS = 'gid,name,workspaces.gid,workspaces.name';

export function readAsanaCredentials(
  credentials: IntegrationCredentials
): Result<AsanaCredentials, IntegrationError> {
  return parseCredentials(asanaCredentialsSchema, credentials);
}

export function createAsanaClient(credentials: AsanaCredentials): AsanaClient {
  const client = new ApiClient();
  client.RETURN_COLLECTION = false;
  client.authentications.token.accessToken = credentials.accessToken;

  const users = new UsersApi(client);
  const tasks = new TasksApi(client);
  return {
    users,
    tasks,
  };
}

export async function verifyAsanaCredentials(
  rawCredentials: IntegrationCredentials
): Promise<Result<VerifiedConnection<AsanaCredentials>, IntegrationError>> {
  const credentials = readAsanaCredentials(rawCredentials);
  if (!credentials.success) return err(credentials.error);

  const client = createAsanaClient(credentials.data);
  try {
    const response = (await client.users.getUser('me', {
      opt_fields: USER_OPT_FIELDS,
    })) as AsanaResponse<AsanaUser>;
    const user = response.data;
    if (!user)
      return err({
        type: 'generic',
        message: 'Unexpected Asana user response',
      });
    const workspace = user.workspaces?.[0];
    const displayName = workspace?.name ?? user.name;
    const displayDetail =
      workspace?.name && user.name && workspace.name !== user.name ? user.name : undefined;
    return ok({
      ...(user.gid ? { account: { id: user.gid } } : {}),
      displayName,
      displayDetail,
      credentials: credentials.data,
    });
  } catch (error) {
    return err(toIntegrationError(error, 'Asana'));
  }
}
