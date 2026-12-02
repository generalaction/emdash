import { describe, expect, it } from 'vitest';
import { createPinoLogger } from './node';
import { prepareFields } from './prepare';
import { redactAll } from './redact';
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
  'X-Signature',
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
  'X-Signature-Help',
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

const HEADER_PAIR_NAMES = [
  'X-Vendor-Auth',
  'X-Signature',
  'stripe-signature',
  'X-Auth',
  'x-amz-credential',
  'x-session-id',
];
const READABLE_PAIR_NAMES = [
  'Content-Type',
  'Accept',
  'X-Request-Id',
  'X-Session-Timeout',
  'X-Signature-Help',
  'X-Auth-Mode',
  'x-authorized',
];

/** One log line through the pino logger and the destination's text scan. */
function logLine(fields: Record<string, unknown>): string {
  const lines: string[] = [];
  const logger = createPinoLogger({
    destination: { write: (line) => void lines.push(redactAll(line)) },
  });
  logger.warn('pairs', fields);
  expect(lines).toHaveLength(1);
  return lines[0];
}

/** Each shape of a `{ name, value }` pair: a field between, value first, and JSON at depth 2. */
function pairShapes(name: string, value: string) {
  const between = { headers: [{ name, comment: 'request', value }] };
  const valueFirst = { headers: [{ value, comment: 'request', name }] };
  const nested = { body: JSON.stringify({ request: JSON.stringify(between) }) };
  return { between, valueFirst, nested };
}

function nestedPair(redacted: unknown): unknown {
  const { body } = redacted as { body: string };
  return JSON.parse(JSON.parse(body).request).headers[0];
}

describe('redactFields header pairs', () => {
  it('redacts a vendor credential header with a field between name and value', () => {
    const input = { headers: [{ name: 'X-Vendor-Auth', comment: 'request', value: 's-1' }] };
    expect(redactFields(input)).toEqual({
      headers: [{ name: 'X-Vendor-Auth', comment: 'request', value: '[REDACTED]' }],
    });
    expect(logLine(input)).not.toContain('s-1');
  });

  it.each(HEADER_PAIR_NAMES)('redacts the value of a %s pair in every shape', (name) => {
    const { between, valueFirst, nested } = pairShapes(name, 'secret-1');
    const pair = { name, comment: 'request', value: '[REDACTED]' };
    expect(redactFields(between)).toEqual({ headers: [pair] });
    expect(redactFields(valueFirst)).toEqual({
      headers: [{ value: '[REDACTED]', comment: 'request', name }],
    });
    expect(nestedPair(redactFields(nested))).toEqual(pair);
    for (const shape of [between, valueFirst, nested])
      expect(logLine(shape)).not.toContain('secret-1');
  });

  it.each(READABLE_PAIR_NAMES)('keeps the value of a %s pair in every shape', (name) => {
    const { between, valueFirst, nested } = pairShapes(name, 'readable-1');
    expect(redactFields(between)).toEqual(between);
    expect(redactFields(valueFirst)).toEqual(valueFirst);
    expect(redactFields(nested)).toEqual(nested);
    for (const shape of [between, valueFirst, nested])
      expect(logLine(shape)).toContain('readable-1');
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

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CREDENTIAL_KEYS = [
  'password',
  'sessionToken',
  'clientSecret',
  'apiKey',
  'X-Api-Key',
  'authorization',
  'Cookie',
  'set-cookie',
  'privateKey',
  'AWS_SECRET_ACCESS_KEY',
  'jwt',
  'bearer',
  'PassWord',
  'XAPIKey',
  '_token',
  'API_KEY_1',
  'db.password',
  'refresh_token',
  'passphrase',
  'githubToken',
];
const READABLE_KEYS = [
  'tokenCount',
  'sessionId',
  'acpSessionId',
  'hasToken',
  'methodSignature',
  'nextPageToken',
  'sshAuth',
  'agentGitCredentials',
  'author',
  'keyboard',
  'cookiePolicy',
  'note',
  'detail',
  'path',
  'publicKey',
  'accessKeyId',
  'jwtIssuer',
  'secretary',
  'passwordless',
];
const CREDENTIAL_HEADERS = [
  'Authorization',
  'cookie',
  'Set-Cookie',
  'Proxy-Authorization',
  'X-Api-Key',
  'x-auth-token',
  'X-Vendor-Auth',
  'X-Signature',
  'stripe-signature',
  'X-Auth',
  'x-amz-credential',
  'x-session-id',
];
const READABLE_HEADERS = ['Content-Type', 'Accept', 'X-Request-Id', 'X-Session-Timeout'];

type Planted = { value: unknown; message: string; secrets: string[]; markers: string[] };

function generate(seed: number): Planted {
  const r = mulberry32(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(r() * items.length)];
  const secrets: string[] = [];
  const markers: string[] = [];
  const pool: object[] = [];
  const secret = () => {
    const s = `Zs${seed}q${secrets.length}x`;
    secrets.push(s);
    return s;
  };
  const marker = () => {
    const m = `Rm${seed}q${markers.length}x`;
    markers.push(m);
    return m;
  };

  function plainObject(depth: number, json: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const n = 1 + Math.floor(r() * 3);
    for (let i = 0; i < n; i++) {
      const roll = r();
      if (roll < 0.3) out[pick(CREDENTIAL_KEYS)] = secret();
      else if (roll < 0.35) out[pick(['auth', 'credentials'])] = [secret()];
      else out[`${pick(READABLE_KEYS)}${i}`] = gen(depth + 1, json);
    }
    return out;
  }

  function gen(depth: number, json: number): unknown {
    if (depth >= 4) return marker();
    const plain = ['obj', 'obj', 'arr', 'pairs', 'json', 'str', 'sparse'];
    const any = [
      ...plain,
      'error',
      'date',
      'url',
      'map',
      'set',
      'buffer',
      'class',
      'shared',
      'cycle',
      'getter',
      'ownToJSON',
    ];
    switch (pick(json > 0 ? plain : any)) {
      case 'obj':
        return plainObject(depth, json);
      case 'arr':
        return Array.from({ length: 1 + Math.floor(r() * 3) }, () => gen(depth + 1, json));
      case 'pairs': {
        const pair: Record<string, unknown> = { name: pick(CREDENTIAL_HEADERS) };
        if (r() < 0.5) pair.comment = 'x';
        pair.value = secret();
        const reversed = Object.fromEntries(Object.entries(pair).reverse());
        return [r() < 0.5 ? pair : reversed, { name: pick(READABLE_HEADERS), value: marker() }];
      }
      case 'json': {
        const levels = 1 + Math.floor(r() * 6);
        if (json + levels > 7) return marker();
        let s: unknown = plainObject(depth + 1, json + levels);
        for (let i = 0; i < levels; i++) s = JSON.stringify(s);
        return s;
      }
      case 'sparse': {
        const sparse: unknown[] = new Array(5);
        sparse[2] = gen(depth + 1, json);
        return sparse;
      }
      case 'error':
        return new Error(`failed ${marker()}`, { cause: plainObject(depth, json) });
      case 'date':
        return new Date(seed);
      case 'url':
        return new URL(`https://user:${secret()}@example.com/p`);
      case 'map':
        return new Map([['password', secret()]]);
      case 'set':
        return new Set([secret()]);
      case 'buffer':
        return Buffer.from('hi');
      case 'class': {
        const hidden = secret();
        class Box {
          note = marker();
          password = secret();
          get sessionToken() {
            return hidden;
          }
          toJSON() {
            return { sessionToken: hidden };
          }
        }
        return new Box();
      }
      case 'shared': {
        const existing = pool.length && r() < 0.5 ? pick(pool) : undefined;
        if (existing) return existing;
        const created = plainObject(depth, json);
        pool.push(created);
        return { first: created, second: created };
      }
      case 'cycle': {
        const self: Record<string, unknown> = { note: marker() };
        self.self = self;
        return self;
      }
      case 'ownToJSON': {
        const hidden = secret();
        return {
          note: marker(),
          toJSON() {
            return { sessionToken: hidden };
          },
        };
      }
      case 'getter': {
        const label = marker();
        return {
          get label() {
            return label;
          },
          get broken(): unknown {
            throw new Error('getter failed');
          },
          get password(): unknown {
            throw new Error('credential getter must not run');
          },
        };
      }
      default:
        return marker();
    }
  }

  const value = plainObject(0, 0);
  let message = `case ${seed}`;
  if (r() < 0.3) {
    let encoded: unknown = { password: secret() };
    for (let i = 0, n = 1 + Math.floor(r() * 3); i < n; i++) encoded = JSON.stringify(encoded);
    message = encoded as string;
  }
  return { value, message, secrets, markers };
}

describe('redactFields randomized', () => {
  it('never throws, writes valid JSON, hides planted secrets and keeps planted markers', () => {
    const lines: string[] = [];
    const logger = createPinoLogger({
      destination: { write: (line) => void lines.push(redactAll(line)) },
    });
    for (let seed = 1; seed <= 2000; seed++) {
      const { value, message, secrets, markers } = generate(seed);
      lines.length = 0;
      expect(
        () => logger.warn(message, value as Record<string, unknown>),
        `seed ${seed}`
      ).not.toThrow();
      expect(lines, `seed ${seed}`).toHaveLength(1);
      expect(() => JSON.parse(lines[0]), `seed ${seed}`).not.toThrow();
      for (const secret of secrets) expect(lines[0], `seed ${seed}`).not.toContain(secret);
      for (const marker of markers) expect(lines[0], `seed ${seed}`).toContain(marker);
    }
  });
});
