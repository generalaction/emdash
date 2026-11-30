import { describe, expect, it } from 'vitest';
import { prepareFields } from './prepare';
import { redactFields } from './redact-fields';

const REDACTED_NAMES = [
  'password',
  'PassWord',
  'dbPassword',
  'REDIS_PASSWORD',
  'passphrase',
  'PassPhrase',
  'token',
  'sessionToken',
  'access_token',
  'refreshToken',
  'id_token',
  'githubToken',
  'csrfToken',
  '_token',
  '__token',
  'token2',
  'TOKEN_2',
  'secret',
  'clientSecret',
  'client_secret',
  'apiKey',
  'APIKey',
  'XAPIKey',
  'x-api-key',
  'X_Api_Key',
  'API_KEY_1',
  'OPENAI_API_KEY',
  'authorization',
  'Proxy-Authorization',
  'Cookie',
  'set-cookie',
  'privateKey',
  'private_key',
  'PRIVATE_KEY',
  'secret_key',
  'secretKey',
  'access_key',
  'signing_key',
  'AWS_SECRET_ACCESS_KEY',
  'STRIPE_SECRET_KEY',
  'jwt',
  'bearer',
  'auth.token',
  'db.password',
  'X-Hub-Signature-256',
  'signature',
  'auth',
  'credentials',
];
const READABLE_NAMES = [
  'tokenCount',
  'tokenizer',
  'maxTokens',
  'inputTokens',
  'tokens',
  'passwordless',
  'secretary',
  'keyboard',
  'author',
  'cookiePolicy',
  'signatureHelp',
  'methodSignature',
  'sessionId',
  'session_id',
  'acpSessionId',
  'ptySessionId',
  'parentSessionId',
  'providerSessionId',
  'provider_session_id',
  'hasToken',
  'hasPassword',
  'hasCredentials',
  'agentGitCredentials',
  'gitCredentials',
  'nextPageToken',
  'pageToken',
  'cancellationToken',
  'sshAuth',
  'authType',
  'authMethod',
  'oauth',
  'publicKey',
  'accessKeyId',
  'AWS_ACCESS_KEY_ID',
  'privateKeyPath',
  'signingKeyId',
  'jwtIssuer',
  'bearerFormat',
  'secretStore',
  'keyId',
  'hostKey',
  'db.host',
];

describe('redactFields key names', () => {
  it.each(REDACTED_NAMES)('redacts %s', (name) => {
    expect(redactFields({ [name]: 'value-1' })).toEqual({ [name]: '[REDACTED]' });
  });

  it.each(READABLE_NAMES)('keeps %s', (name) => {
    expect(redactFields({ [name]: 'value-1' })).toEqual({ [name]: 'value-1' });
  });

  it('keeps boolean and null values under any key, and walks an auth object', () => {
    expect(redactFields({ password: false, token: null, apiKey: true })).toEqual({
      password: false,
      token: null,
      apiKey: true,
    });
    expect(
      redactFields({ auth: { type: 'ssh-agent', password: 'p-1' }, credentials: { user: 'u' } })
    ).toEqual({ auth: { type: 'ssh-agent', password: '[REDACTED]' }, credentials: { user: 'u' } });
  });
});

describe('redactFields bounds', () => {
  it('counts a sparse array by its length and falls back to prepareFields', () => {
    const value = { items: new Array(5000), apiKey: 'value-1' };
    expect(redactFields(value)).toEqual(prepareFields(value));
    const nested = { arr: Array.from({ length: 2047 }, () => new Array(2047)) };
    expect(redactFields({ ...nested, pad: 1 })).toEqual(prepareFields({ ...nested, pad: 1 }));
  });
});
