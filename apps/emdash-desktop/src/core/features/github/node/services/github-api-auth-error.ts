import type { IntegrationCredentialError } from '@core/features/integrations/api/node/integration-credential-reader';

export class GitHubApiAuthErrorException extends Error {
  constructor(readonly authError: IntegrationCredentialError) {
    super(authError.message);
    this.name = 'GitHubApiAuthErrorException';
  }
}
