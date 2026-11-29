import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { redactAll, redactPii, redactSecrets, withheldText } from './redact';
import { LAYOUT_SECRET, layoutCases } from './redact-layout-cases';

// Shaped like a GitHub token without being one.
const GITHUB_TOKEN = `ghp_${'a'.repeat(36)}`;

describe('redactSecrets', () => {
  it('redacts authorization headers', () => {
    expect(redactSecrets('authorization: Bearer abc123')).toContain('[REDACTED]');
  });

  it('redacts api_key= assignment', () => {
    expect(redactSecrets('api_key=super-secret-key')).toContain('[REDACTED]');
  });

  it('redacts token field', () => {
    expect(redactSecrets('token: ghp_123456')).toContain('[REDACTED]');
  });

  it('redacts GitHub tokens', () => {
    expect(redactSecrets('ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toContain(
      '[REDACTED_GITHUB_TOKEN]'
    );
  });

  it('redacts OpenAI keys', () => {
    expect(redactSecrets('sk-abcdefghijklmnopqrstuvwxyz123456')).toContain('[REDACTED_OPENAI_KEY]');
  });

  it('redacts PEM blocks', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpA\n-----END RSA PRIVATE KEY-----';
    expect(redactSecrets(pem)).toBe('[REDACTED_PEM_BLOCK]');
  });

  it('redacts credentials in DSNs', () => {
    expect(redactSecrets('postgres://user:pass@host/db')).toBe(
      'postgres://[REDACTED_CREDENTIALS]@host/db'
    );
  });

  it('keeps the host of a credential URL in a Git diagnostic', () => {
    const stderr = `fatal: unable to access 'https://x-access-token:${GITHUB_TOKEN}@github.com/acme/app.git/': The requested URL returned error: 403`;

    expect(redactSecrets(stderr)).toBe(
      "fatal: unable to access 'https://[REDACTED_CREDENTIALS]@github.com/acme/app.git/': The requested URL returned error: 403"
    );
  });

  it.each([
    ['classic', `ghp_${'a'.repeat(36)}`],
    ['OAuth', `gho_${'a'.repeat(36)}`],
    ['refresh', `ghr_${'a'.repeat(76)}`],
    ['fine-grained', `github_pat_${'A'.repeat(22)}_${'b'.repeat(59)}`],
  ])('redacts %s GitHub tokens', (_kind, token) => {
    expect(redactSecrets(`remote: ${token} rejected`)).toBe(
      'remote: [REDACTED_GITHUB_TOKEN] rejected'
    );
  });

  it('redacts GitLab tokens', () => {
    expect(redactSecrets(`https://gitlab.com/api/v4?private=glpat-${'x'.repeat(20)}`)).toBe(
      'https://gitlab.com/api/v4?private=[REDACTED_GITLAB_TOKEN]'
    );
  });

  it.each([
    ['> Authorization: Bearer abc.def', '> Authorization: [REDACTED]'],
    ['> Authorization: Basic dXNlcjpwYXNz', '> Authorization: [REDACTED]'],
    ['> Authorization: token abc123', '> Authorization: [REDACTED]'],
    ['> X-Emdash-Token: 0123abcd', '> X-Emdash-Token: [REDACTED]'],
  ])('redacts HTTP credential headers: %s', (header, expected) => {
    expect(redactSecrets(header)).toBe(expected);
  });

  it('leaves secret-free Git diagnostics intact', () => {
    const stderr = [
      'remote: Invalid username or token. Password authentication is not supported for Git operations.',
      "fatal: Authentication failed for 'https://github.com/acme/app.git/'",
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    ].join('\n');

    expect(redactSecrets(stderr)).toBe(stderr);
  });
});

// Fake credentials only. Each value is the part that must not survive redaction.
const CREDENTIAL_HEADERS: Array<[string, string, string]> = [
  ['Basic', 'Authorization: Basic dXNlcjpzM2NyZXQ=', 'dXNlcjpzM2NyZXQ='],
  ['lowercase basic', 'authorization: basic Zm9vOmJhcg==', 'Zm9vOmJhcg=='],
  ['token', 'authorization: token abc123def', 'abc123def'],
  ['Bearer', 'authorization: Bearer abc123', 'abc123'],
  [
    'Digest',
    'Authorization: Digest username="alice", realm="r", nonce="n0nce", response="6629fae49393a05397450978507c4ef1"',
    '6629fae49393a05397450978507c4ef1',
  ],
  ['Negotiate', 'Authorization: Negotiate YIIfakeKerberosTicket==', 'YIIfakeKerberosTicket'],
  ['NTLM', 'Authorization: NTLM TlRMTVNTUAABAAAAB4IIog==', 'TlRMTVNTUAABAAAAB4IIog'],
  [
    'AWS4-HMAC-SHA256',
    'Authorization: AWS4-HMAC-SHA256 Credential=AKIDFAKE/20261129/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=fe5f80f77d5fa3beca038a248ff027d0',
    'fe5f80f77d5fa3beca038a248ff027d0',
  ],
  ['vendor scheme', 'Authorization: SharedKey fakeaccount:c2lnbmF0dXJl', 'c2lnbmF0dXJl'],
  ['quoted value', 'Authorization: "Basic ZmFrZTpmYWtl"', 'ZmFrZTpmYWtl'],
  ['Proxy-Authorization', 'Proxy-Authorization: basic Zm9vOmJhcg==', 'Zm9vOmJhcg=='],
  [
    'Proxy-Authorization Digest',
    'Proxy-Authorization: Digest username="bob", response="0a4f113eab"',
    '0a4f113eab',
  ],
  ['Cookie', 'Cookie: session=fakesession123; theme=dark', 'fakesession123'],
  ['Set-Cookie', 'Set-Cookie: sid=fakesid456; Path=/; HttpOnly', 'fakesid456'],
];

/** The header line with its value replaced: `Name: [REDACTED]`. */
function redactedHeader(header: string): string {
  return `${header.slice(0, header.indexOf(':'))}: [REDACTED]`;
}

describe('credential headers', () => {
  it.each(CREDENTIAL_HEADERS)('redacts the whole %s value', (_scheme, header, secret) => {
    for (const redact of [redactSecrets, redactAll]) {
      const redacted = redact(`> ${header}`);
      expect(redacted).toBe(`> ${redactedHeader(header)}`);
      expect(redacted).not.toContain(secret);
    }
  });

  it.each(CREDENTIAL_HEADERS)(
    'redacts the %s value in a serialized log line and keeps the next line',
    (_scheme, header, secret) => {
      const message = `remote: ${header}\nremote: next line stays`;
      const expected = `remote: ${redactedHeader(header)}\nremote: next line stays`;
      // Once serialized (the file transport's view), and once more (a renderer error object).
      const line = JSON.stringify({
        msg: message,
        data: [{ message: JSON.stringify({ message }) }],
      });

      const redacted = redactAll(line);

      expect(redacted).not.toContain(secret);
      const parsed = JSON.parse(redacted) as { msg: string; data: Array<{ message: string }> };
      expect(parsed.msg).toBe(expected);
      expect(JSON.parse(parsed.data[0].message)).toEqual({ message: expected });
    }
  );

  it('stops at a raw line break, including after a bare scheme word', () => {
    expect(redactSecrets('authorization: basic\nThe next sentence survives')).toBe(
      'authorization: [REDACTED]\nThe next sentence survives'
    );
    expect(redactSecrets('token:\nnext line')).toBe('token:\nnext line');
    expect(redactSecrets('Authorization: Basic Zm9v\r\nHost: example.invalid')).toBe(
      'Authorization: [REDACTED]\r\nHost: example.invalid'
    );
  });

  it('stops at a serialized line break', () => {
    expect(redactAll(String.raw`"remote: Authorization: Basic Zm9v\nremote: next"`)).toBe(
      String.raw`"remote: Authorization: [REDACTED]\nremote: next"`
    );
    expect(redactAll(String.raw`authorization: basic\nThe next`)).toBe(
      String.raw`authorization: [REDACTED]\nThe next`
    );
    expect(redactAll(String.raw`token: abc\\nremote: next`)).toBe(
      String.raw`token: [REDACTED]\\nremote: next`
    );
  });

  it('keeps the remote lines of a Git diagnostic that echoes credential headers', () => {
    const stderr = [
      'remote: Proxy error report. Received headers:',
      'remote: Authorization: Basic ZmFrZXVzZXI6ZmFrZXBhc3N3b3Jk',
      'remote: Authorization: Digest username="fake", response="ffffeeee"',
      'remote: Proxy-Authorization: NTLM TlRMTVNTUAAfake',
      'remote: Note: basic auth is disabled; use a token from your account page.',
      "fatal: unable to access 'https://example.invalid/repo.git/': The requested URL returned error: 500",
    ].join('\n');
    const expected = [
      'remote: Proxy error report. Received headers:',
      'remote: Authorization: [REDACTED]',
      'remote: Authorization: [REDACTED]',
      'remote: Proxy-Authorization: [REDACTED]',
      'remote: Note: basic auth is disabled; use a token from your account page.',
      "fatal: unable to access 'https://example.invalid/repo.git/': The requested URL returned error: 500",
    ].join('\n');

    expect(redactSecrets(stderr)).toBe(expected);
    expect(JSON.parse(redactAll(JSON.stringify({ msg: stderr })))).toEqual({ msg: expected });
  });

  it.each([
    [
      'an escaped quote',
      String.raw`Authorization: Digest username="a\"b", response="FAKE_RESPONSE"`,
    ],
    [
      'an escaped backslash before the closing quote',
      String.raw`Authorization: Digest username="a\\", response="FAKE_RESPONSE"`,
    ],
    [
      'an escaped backslash and an escaped quote',
      String.raw`Authorization: Digest username="a\\\"b", response="FAKE_RESPONSE"`,
    ],
    ['an unbalanced quote', 'Authorization: "Basic FAKE_RESPONSE'],
    [
      'an unbalanced quote ending in an escaped quote',
      String.raw`Authorization: Digest username="a\", response=FAKE_RESPONSE`,
    ],
  ])('redacts a Digest value with %s, raw and serialized', (_case, header) => {
    expect(redactSecrets(header)).toBe('Authorization: [REDACTED]');
    let line = JSON.stringify({ msg: `${header}\nnext line stays` });
    let expected: unknown = { msg: 'Authorization: [REDACTED]\nnext line stays' };
    for (let level = 1; level <= 2; level += 1) {
      const redacted = redactAll(line);
      expect(redacted).not.toContain('FAKE_RESPONSE');
      expect(JSON.parse(redacted)).toEqual(expected);
      expected = { msg: JSON.stringify(expected) };
      line = JSON.stringify({ msg: line });
    }
  });

  it('redacts a folded parameter whose quoted value contains an escaped quote', () => {
    const folded =
      String.raw`Proxy-Authorization: Digest username="x",` +
      '\n' +
      String.raw`  realm="r\"q", response="FAKE_FOLDED"`;
    expect(redactSecrets(`${folded}\nnext`)).toBe(
      'Proxy-Authorization: [REDACTED]\n  [REDACTED]\nnext'
    );
    expect(JSON.parse(redactAll(JSON.stringify({ msg: `${folded}\nnext` })))).toEqual({
      msg: 'Proxy-Authorization: [REDACTED]\n  [REDACTED]\nnext',
    });
  });

  it('ends a single-quoted header at its closing quote', () => {
    expect(
      redactAll('curl -H \'Authorization: Digest response="abc"\' https://api.example.invalid/x')
    ).toBe("curl -H 'Authorization: [REDACTED]' https://api.example.invalid/x");
  });

  it('redacts folded (obs-fold) continuation lines made of auth parameters', () => {
    const folded = [
      'remote: Authorization: Digest username="fake",',
      'remote:   response="FOLDED_SECRET", nonce=n0nce,',
      'remote: \tcnonce="FOLDED_CNONCE", opaque=fakeopaque',
      'remote: Note: next line stays',
    ].join('\n');
    const expected = [
      'remote: Authorization: [REDACTED]',
      'remote:   [REDACTED]',
      'remote: \t[REDACTED]',
      'remote: Note: next line stays',
    ].join('\n');

    expect(redactSecrets(folded)).toBe(expected);
    expect(
      redactSecrets('Proxy-Authorization: Digest a=1,\n  realm="r", signature=FOLDED_SIG')
    ).toBe('Proxy-Authorization: [REDACTED]\n  [REDACTED]');
    const line = JSON.stringify({ msg: folded, nested: JSON.stringify({ msg: folded }) });
    const parsed = JSON.parse(redactAll(line)) as { msg: string; nested: string };
    expect(parsed.msg).toBe(expected);
    expect(JSON.parse(parsed.nested)).toEqual({ msg: expected });
  });

  it('stops following continuation lines at the first line that is not auth parameters', () => {
    for (const next of [
      '    at fetch (client.ts:1:1)',
      '  Accept: application/json',
      '  timeout=30 seconds',
      '  - item: value',
      'unindented=value',
    ]) {
      const text = `Authorization: Digest username="a",\n  response="FOLDED_SECRET"\n${next}`;
      expect(redactSecrets(text)).toBe(`Authorization: [REDACTED]\n  [REDACTED]\n${next}`);
      expect(redactSecrets(`Authorization: Bearer abc\n${next}`)).toBe(
        `Authorization: [REDACTED]\n${next}`
      );
    }
  });

  it('keeps ordinary sentences that use the words basic, token, and authorization', () => {
    const prose = [
      'Use basic auth or a token for access.',
      'The authorization header is missing; token-based auth is the basic option.',
      'remote: Our basic plan includes token-based auth and basic support.',
      'Authorization failed for user',
    ].join('\n');

    expect(redactSecrets(prose)).toBe(prose);
    expect(redactAll(JSON.stringify({ msg: prose }))).toBe(JSON.stringify({ msg: prose }));
  });

  it('redacts a key followed by a colon even in prose, which is acceptable', () => {
    expect(redactSecrets('token: basic support is enabled')).toBe('token: [REDACTED] is enabled');
    expect(redactSecrets('Missing authorization: sign in again')).toBe(
      'Missing authorization: [REDACTED]'
    );
  });

  it('is idempotent', () => {
    for (const [, header] of CREDENTIAL_HEADERS) {
      const once = redactAll(JSON.stringify({ msg: `${header}\nnext` }));
      expect(redactAll(once)).toBe(once);
    }
  });
});

describe('credential header families by suffix', () => {
  it.each([
    ['X-GitHub-Token: SharedKey VENDOR_SECRET', 'X-GitHub-Token: [REDACTED]'],
    ['X-Amz-Security-Token: SharedKey AWS_SECRET', 'X-Amz-Security-Token: [REDACTED]'],
    ['X-Hub-Signature-256: sha256=FAKE_SIG extra', 'X-Hub-Signature-256: [REDACTED]'],
    ['X-Hub-Signature: sha256 FAKE_SIG', 'X-Hub-Signature: [REDACTED]'],
    ['X-Vendor-Auth: SharedKey FAKE', 'X-Vendor-Auth: [REDACTED]'],
    ['X-Client-Secret: two words', 'X-Client-Secret: [REDACTED]'],
    ['GITHUB_TOKEN: two words', 'GITHUB_TOKEN: [REDACTED]'],
    ['remote: X-GitHub-Token: SharedKey FAKE', 'remote: X-GitHub-Token: [REDACTED]'],
    ['> X-Api-Key: two words', '> X-Api-Key: [REDACTED]'],
    ['  X-Session-Id: two words', '  X-Session-Id: [REDACTED]'],
    ['"X-Vendor-Auth: SharedKey FAKE"', '"X-Vendor-Auth: [REDACTED]"'],
  ])('redacts the whole value of %s', (header, expected) => {
    expect(redactSecrets(header)).toBe(expected);
    const message = `${header}\nremote: next line stays`;
    const parsed = JSON.parse(redactAll(JSON.stringify({ msg: message }))) as { msg: string };
    expect(parsed.msg).toBe(`${expected}\nremote: next line stays`);
  });

  it('leaves other headers and mid-sentence mentions to the narrower rules', () => {
    expect(redactSecrets('Content-Type: application/json')).toBe('Content-Type: application/json');
    expect(redactSecrets('X-Request-Id: 1234 5678')).toBe('X-Request-Id: 1234 5678');
    // Not in header position: only the generic key rule applies, as on main.
    expect(redactSecrets('We use the refresh-token: flow in production.')).toBe(
      'We use the refresh-token: [REDACTED] in production.'
    );
  });

  it('redacts suffix-family keys in JSON', () => {
    const line = '{"headers":{"x-github-token":"SharedKey FAKE","content-type":"json"}}';
    expect(redactAll(line)).toBe(
      '{"headers":{"x-github-token":"[REDACTED]","content-type":"json"}}'
    );
  });
});

describe('JSON-quoted credentials', () => {
  it.each([
    ['authorization', 'Digest username=\\"alice\\", response=\\"6629fae4\\"'],
    ['Authorization', 'NTLM TlRMTVNTUAABAAAA'],
    ['proxy-authorization', 'Digest username=\\"bob\\", response=\\"0a4f113e\\"'],
    ['Proxy-Authorization', 'Basic Zm9vOmJhcg=='],
    ['cookie', 'session=fakesession123; theme=dark'],
    ['set-cookie', 'sid=fakesid456; Path=/'],
    ['x-api-key', 'fake-api-key-789'],
    ['x-emdash-token', 'fake-emdash-token'],
    ['private-token', 'fake-gitlab-token'],
  ])('redacts the whole "%s" value, escaped quotes included', (key, rawValue) => {
    const line = `{"headers":{"${key}":"${rawValue}","accept":"application/json"}}`;
    const expected = `{"headers":{"${key}":"[REDACTED]","accept":"application/json"}}`;

    expect(redactAll(line)).toBe(expected);
    expect(redactAll(JSON.stringify({ msg: line }))).toBe(JSON.stringify({ msg: expected }));
  });

  it('keeps non-credential header values', () => {
    const line = '{"headers":{"accept":"application/json","user-agent":"emdash"}}';
    expect(redactAll(line)).toBe(line);
  });
});

describe('credential header arrays and name/value pairs', () => {
  const shapes: Array<[string, unknown]> = [
    ['an Authorization array', { authorization: ['Digest ARRAY_SECRET', 'Basic ARRAY_SECRET'] }],
    ['a Set-Cookie array', { headers: { 'Set-Cookie': ['sid=ARRAY_SECRET; Path=/', 'b=2'] } }],
    ['a vendor header array', { headers: { 'x-github-token': ['SharedKey ARRAY_SECRET'] } }],
    ['a name/value pair', { headers: [{ name: 'Authorization', value: 'Digest ARRAY_SECRET' }] }],
    [
      'a value/name pair',
      { headers: [{ value: 'NTLM ARRAY_SECRET', name: 'proxy-authorization' }] },
    ],
    ['a cookie pair', { headers: [{ name: 'Cookie', value: 'sid=ARRAY_SECRET' }] }],
    ['a vendor pair', { headers: [{ name: 'X-Amz-Security-Token', value: 'ARRAY_SECRET' }] }],
  ];

  it.each(shapes)('redacts %s at every serialization level', (_shape, value) => {
    for (const line of [
      JSON.stringify(value),
      JSON.stringify(value, null, 2),
      JSON.stringify({ msg: JSON.stringify(value) }),
      JSON.stringify({ msg: JSON.stringify(value, null, 2) }),
    ]) {
      const redacted = redactAll(line);
      expect(redacted).not.toContain('ARRAY_SECRET');
      expect(() => JSON.parse(redacted)).not.toThrow();
    }
  });

  it('keeps the structure and non-credential entries', () => {
    const value = {
      headers: [
        { name: 'Authorization', value: 'Digest ARRAY_SECRET' },
        { name: 'Accept', value: 'application/json' },
      ],
      accept: ['json', 'text'],
    };
    expect(JSON.parse(redactAll(JSON.stringify(value)))).toEqual({
      headers: [
        { name: 'Authorization', value: '[REDACTED]' },
        { name: 'Accept', value: 'application/json' },
      ],
      accept: ['json', 'text'],
    });
  });
});

describe('percent-encoded credentials', () => {
  it.each([
    [
      'GET /?q=Authorization%3A%20Digest%20username%3D%22a%22%2C%20response%3D%22PCT_SECRET%22&page=2',
      'GET /?q=Authorization%3A%20[REDACTED]&page=2',
    ],
    ['GET /cb?access_token%3DPCT_TOKEN%26x%3D1', 'GET /cb?access_token%3D[REDACTED]%26x%3D1'],
    [
      'GET /cb?next=%2Fhome%3Fpassword%3DPCT_PASS%26tab%3D1',
      'GET /cb?next=%2Fhome%3Fpassword%3D[REDACTED]%26tab%3D1',
    ],
    [
      'GET /cb?h=X-GitHub-Token%3A+SharedKey+PCT_VENDOR&ok=1',
      'GET /cb?h=X-GitHub-Token%3A+[REDACTED]&ok=1',
    ],
    [
      'GET /cb?h=proxy-authorization%3a%20NTLM%20PCT_NTLM',
      'GET /cb?h=proxy-authorization%3a%20[REDACTED]',
    ],
  ])('redacts %s', (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
    expect(JSON.parse(redactAll(JSON.stringify({ msg: input })))).toEqual({ msg: expected });
  });

  it('leaves ordinary percent-encoded URLs alone', () => {
    for (const url of [
      'GET /search?q=reset%20password%20help&lang=en',
      'GET /a%3Ab%3Dc?x=%E2%9C%93',
      'GET /docs/authorization%20guide.html',
      'GET /?redirect=https%3A%2F%2Fexample.invalid%2Ftoken-info',
    ]) {
      expect(redactSecrets(url)).toBe(url);
    }
  });
});

describe('redactPii', () => {
  it('redacts email addresses', () => {
    expect(redactPii('person@example.com')).toContain('[REDACTED_EMAIL]');
  });

  it('redacts /Users/ paths', () => {
    expect(redactPii('/Users/alice/projects')).toContain('[REDACTED_USER]');
  });

  it('redacts /home/ paths', () => {
    expect(redactPii('/home/bob/work')).toContain('[REDACTED_USER]');
  });

  it('redacts IPv4 addresses', () => {
    expect(redactPii('192.168.1.25')).toContain('[REDACTED_IP]');
  });
});

describe('redactAll', () => {
  it('applies both secret and PII redaction', () => {
    const input = 'token: abc\nemail person@example.com';
    const result = redactAll(input);
    expect(result).toContain('[REDACTED]');
    expect(result).toContain('[REDACTED_EMAIL]');
  });
});

describe('PEM blocks', () => {
  // Assembled at test time so the source holds no private-key armor line for secret scanners.
  const armor = (edge: 'BEGIN' | 'END', label: string) => `-----${edge} ${label}-----`;
  const key = [
    armor('BEGIN', 'PRIVATE KEY'),
    'FAKEKEYBODY0123456789',
    armor('END', 'PRIVATE KEY'),
  ].join('\n');

  it('redacts each block and keeps the text around it', () => {
    expect(redactSecrets(`before\n${key}\nbetween\n${key}\nafter`)).toBe(
      'before\n[REDACTED_PEM_BLOCK]\nbetween\n[REDACTED_PEM_BLOCK]\nafter'
    );
  });

  it('redacts an encrypted block whose headers contain single dashes', () => {
    const encrypted = [
      armor('BEGIN', 'RSA PRIVATE KEY'),
      'Proc-Type: 4,ENCRYPTED',
      'DEK-Info: DES-EDE3-CBC,FAKE0123456789AB',
      'FAKEENCRYPTEDBODY',
      armor('END', 'RSA PRIVATE KEY'),
    ].join('\n');
    expect(redactSecrets(encrypted)).toBe('[REDACTED_PEM_BLOCK]');
  });

  it('redacts a block inside a serialized log line', () => {
    const line = JSON.stringify({ msg: `key:\n${key}\ndone` });
    expect(JSON.parse(redactAll(line))).toEqual({ msg: 'key:\n[REDACTED_PEM_BLOCK]\ndone' });
  });

  it('redacts the block that follows an unterminated BEGIN line', () => {
    expect(redactSecrets(`-----BEGIN CERTIFICATE-----\nMIIB\n${key}`)).toBe(
      '-----BEGIN CERTIFICATE-----\nMIIB\n[REDACTED_PEM_BLOCK]'
    );
  });

  it('leaves dashed text that is not a PEM block alone', () => {
    const text = '-----BEGIN-----\n----- not a key -----\n-----END X-----';
    expect(redactSecrets(text)).toBe(text);
  });
});

describe('anchored token, email, and URL patterns', () => {
  const jwt = `eyJ${'a'.repeat(10)}.eyJ${'b'.repeat(10)}.${'c'.repeat(10)}`;

  it.each([
    [`OPENAI_API_KEY=sk-${'a'.repeat(24)}`, 'OPENAI_API_KEY=[REDACTED_OPENAI_KEY]'],
    [`key sk-${'a'.repeat(24)} rejected`, 'key [REDACTED_OPENAI_KEY] rejected'],
    [`(sk-ant-${'a'.repeat(24)})`, '([REDACTED_ANTHROPIC_KEY])'],
    [`x glpat-${'a'.repeat(20)}`, 'x [REDACTED_GITLAB_TOKEN]'],
    [`slack xoxb-${'1'.repeat(20)}`, 'slack [REDACTED_SLACK_TOKEN]'],
    [`Bearer ${jwt}`, 'Bearer [REDACTED_JWT]'],
    [
      'see:https://fakeuser:fakepass@example.invalid/x',
      'see:https://[REDACTED_CREDENTIALS]@example.invalid/x',
    ],
    ['clone xgit+ssh://u:p@host/x', 'clone xgit+ssh://[REDACTED_CREDENTIALS]@host/x'],
    [
      `x a${'1'.repeat(40)}://u:FakePass@host/x`,
      `x a${'1'.repeat(40)}://[REDACTED_CREDENTIALS]@host/x`,
    ],
    [`foo-sk-${'a'.repeat(24)}`, 'foo-[REDACTED_OPENAI_KEY]'],
    [`apikey-sk-${'a'.repeat(24)}`, 'apikey-[REDACTED_OPENAI_KEY]'],
    [`foo-eyJ${'a'.repeat(10)}.eyJ${'b'.repeat(10)}.${'c'.repeat(10)}`, 'foo-[REDACTED_JWT]'],
  ])('redacts %s', (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it('redacts email addresses in prose, including dotted local parts', () => {
    expect(redactPii('mail first.last+tag@mail.example.com, or a@b.co.')).toBe(
      'mail [REDACTED_EMAIL], or [REDACTED_EMAIL].'
    );
  });
});

describe('key/value layouts redacted on main', () => {
  // Generated, not hand-written: redact.main-layout-corpus.json records, as a bitset over
  // layoutCases(), which inputs origin/main's redactSecrets redacts.
  const corpus = JSON.parse(
    readFileSync(new URL('./redact.main-layout-corpus.json', import.meta.url), 'utf8')
  ) as { total: number; mainRedacts: number; bitset: string };
  const bits = Buffer.from(corpus.bitset, 'base64');
  const cases = [...layoutCases()];
  const redactedOnMain = cases.filter((c) => (bits[c.index >> 3] >> (c.index & 7)) & 1);

  it('enumerates the generated corpus', () => {
    expect(cases).toHaveLength(corpus.total);
    expect(redactedOnMain).toHaveLength(corpus.mainRedacts);
    expect(corpus.mainRedacts).toBeGreaterThan(9000);
  });

  it('still redacts every layout main redacts, without exceptions', () => {
    const leaks = redactedOnMain
      .filter((c) => redactSecrets(c.input).includes(LAYOUT_SECRET))
      .map((c) => c.input);

    expect(leaks).toEqual([]);
  });
});

describe('quoted values after line breaks', () => {
  it.each([
    ['{"password":\n"FAKE_PASSWORD"}', '{"password":\n"[REDACTED]"}'],
    ['{\r\n  "token" :\r\n    "FAKE_PASSWORD"\r\n}', '{\r\n  "token" :\r\n    "[REDACTED]"\r\n}'],
    [
      '{\n  "client_secret"\n  :\n  "FAKE_PASSWORD",\n  "x": 1\n}',
      '{\n  "client_secret"\n  :\n  "[REDACTED]",\n  "x": 1\n}',
    ],
    [
      'config:\n  password: "FAKE_PASSWORD"\n  other: x',
      'config:\n  password: "[REDACTED]"\n  other: x',
    ],
    ["token=\n  'FAKE_PASSWORD'", "token=\n  '[REDACTED]'"],
  ])('redacts %j', (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
    expect(JSON.parse(redactAll(JSON.stringify({ msg: input })))).toEqual({ msg: expected });
  });

  it('redacts a quoted value at a different escape level from its key, as main did', () => {
    expect(redactSecrets('"password":\\"FAKE_PASSWORD\\"')).toBe('"password":\\"[REDACTED]\\"');
    expect(redactSecrets('\\"password\\": "FAKE_PASSWORD"')).toBe('\\"password\\": "[REDACTED]"');
  });

  it('redacts a pretty-printed value on a line with a one-word prefix such as remote:', () => {
    const body = [
      'remote: {',
      'remote:   "user": "fakeuser",',
      'remote:   "password":',
      'remote:     "FAKE_PASSWORD",',
      'remote:   "remember": true',
      'remote: }',
    ].join('\n');
    const expected = body.replace('FAKE_PASSWORD', '[REDACTED]');
    expect(redactSecrets(body)).toBe(expected);
    expect(JSON.parse(redactAll(JSON.stringify({ msg: body })))).toEqual({ msg: expected });
    expect(redactSecrets('> "token":\n>   "FAKE_PASSWORD"')).toBe('> "token":\n>   "[REDACTED]"');
    // Only a quoted key's value: another key's value on a prefixed line is untouched.
    expect(redactSecrets('remote:   "user":\nremote:     "alice"')).toBe(
      'remote:   "user":\nremote:     "alice"'
    );
  });

  it.each([
    ['password:\n  hunter2', 'password:\n  [REDACTED]'],
    ['Authorization:\n  Basic FAKE_SECRET', 'Authorization:\n  [REDACTED]'],
    ['remote: password:\nremote:   hunter2', 'remote: password:\nremote:   [REDACTED]'],
    [
      'remote: Authorization:\nremote:   Basic FAKE_SECRET',
      'remote: Authorization:\nremote:   [REDACTED]',
    ],
    ['remote: password:\nremote: hunter2', 'remote: password:\nremote: [REDACTED]'],
    ['Authorization:\n  Digest response="FAKE_SECRET"\nnext', 'Authorization:\n  [REDACTED]\nnext'],
    ['password:\nhunter2', 'password:\n[REDACTED]'],
    ['{password:\nhunter2}', '{password:\n[REDACTED]}'],
    ['password\n: hunter2', 'password\n: [REDACTED]'],
    ['password:\n  "quoted secret"', 'password:\n  "[REDACTED]"'],
    // Wrapped output: the scheme word stays on the key line and the credential moves down.
    ['Authorization: Bearer\n  FAKE_SECRET', 'Authorization: [REDACTED]\n  [REDACTED]'],
    [
      'remote: Authorization: Bearer\nremote:   FAKE_SECRET',
      'remote: Authorization: [REDACTED]\nremote:   [REDACTED]',
    ],
    ['Authorization: Bearer\nFAKE_SECRET', 'Authorization: [REDACTED]\n[REDACTED]'],
    // Any repeated line prefix, including multiword ones, CRLF, and a tab after the prefix.
    ['npm ERR! password:\nnpm ERR! hunter2', 'npm ERR! password:\nnpm ERR! [REDACTED]'],
    [
      'remote: Authorization:\r\nremote:\tBasic FAKE_SECRET',
      'remote: Authorization:\r\nremote:\t[REDACTED]',
    ],
    // An indented value is redacted to the end of its line.
    ['password:\n  hunter two', 'password:\n  [REDACTED]'],
    ['remote: password:\nremote:   hunter two', 'remote: password:\nremote:   [REDACTED]'],
    // An unindented value may be followed by a comment, which is kept.
    ['password:\nhunter2 # generated', 'password:\n[REDACTED] # generated'],
  ])('redacts a value on the line after its key: %j', (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
    expect(JSON.parse(redactAll(JSON.stringify({ msg: input })))).toEqual({ msg: expected });
  });

  it.each([
    // Prose after a key: the next line holds more than one value.
    'Missing token:\nPlease sign in again',
    'token:\nnext line',
    // A nested key, a blank line in between, or a different prefix is not the value.
    'password:\n  username: alice',
    'password:\n\n  hunter2',
    'remote: password:\nerror: hunter2',
    // Every line of Git's remote output shares the prefix, so the prefix alone proves nothing.
    'remote: Missing token:\nremote: Please sign in again',
    'npm ERR! Missing token:\nnpm ERR! Please sign in again',
    // A same-depth YAML sibling, a word that only starts like the prefix, and a value glued to `#`.
    'config:\n  password:\n  other: x',
    'the token:\ntherefore we stop',
    'password:\nhunter2#notcomment more',
  ])('does not take an unrelated next line as the value: %j', (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it('keeps prose after a key line that ends in a scheme word', () => {
    expect(redactSecrets('Authorization: Bearer\nnext line of prose')).toBe(
      'Authorization: [REDACTED]\nnext line of prose'
    );
  });
});

describe('redaction time on adversarial input', () => {
  // A ~1 MB log line. Linear scans finish in milliseconds; a quadratic one takes minutes.
  const SIZE = 1_000_000;
  const BOUND_MS = 1_000;

  function timed(redact: (value: string) => string, input: string): number {
    const start = performance.now();
    redact(input);
    return performance.now() - start;
  }

  it.each([
    ['repeated BEGIN lines', '-----BEGIN X-----'],
    ['repeated BEGIN lines without labels', '-----BEGIN'],
    ['BEGIN lines and dashes', '-----BEGIN X----------'],
    ['a dotted run', 'a.'],
    ['a dashed run', 'a-'],
    ['an email-like run', 'a@a.'],
    ['a Git host-like run', 'git@a.'],
    ['a URL-like run', 'a://a:'],
    ['repeated OpenAI prefixes', 'sk-'],
    ['repeated Anthropic prefixes', 'sk-ant-'],
    ['repeated GitLab prefixes', 'glpat-'],
    ['repeated Slack prefixes', 'xoxb-'],
    ['repeated JWT prefixes', 'eyJ-'],
    ['dash-prefixed JWT-like runs', 'eyJ-eyJaaaaaaaa.'],
    ['dashed OpenAI prefixes after a word', 'x-sk-'],
    ['short Slack bodies', 'xoxb-1_'],
    ['JWT-like segments', 'eyJaaaaaaaa.'],
    ['repeated GitHub prefixes', 'github_pat_'],
    ['repeated key assignments', 'token='],
    ['repeated credential headers', 'Authorization: '],
    ['credential header quotes', 'Authorization: "a'],
    ['credential header backslashes', 'Authorization: \\\\'],
    ['repeated quoted keys', '"authorization":"\\'],
    ['repeated escaped quoted keys', '\\"authorization\\":\\"'],
    ['MAC- and IP-like runs', '0a:1.'],
    ['folded auth parameter lines', 'Authorization: x\n  a=b,'],
    [
      'a folded parameter followed by spaces and text',
      ' ',
      'Authorization: x\n  a=b',
      'not a parameter',
    ],
    [
      'a folded parameter followed by tabs and text',
      '\t',
      'Authorization: x\n  a=b',
      'not a parameter',
    ],
    [
      'a folded parameter followed by mixed blanks and text',
      ' \t',
      'Authorization: x\n  a=b',
      'x y',
    ],
    [
      'a folded parameter followed by serialized tabs and text',
      '\\t',
      'Authorization: x\\n  a=b',
      'x y',
    ],
    ['a folded comma followed by spaces and text', ' ', 'Authorization: x\n  a=b,', 'x y'],
    ['many short failing folded lines', 'Authorization: x\n  a=b  ,  c d\n'],
    ['a long run of spaces', ' '],
    ['repeated keys with empty values', 'password:\n'],
    ['a lone next-line value followed by blanks and text', ' ', 'password:\nhunter2', 'x'],
    ['long shared line prefixes', 'a', 'password:\n', ' x'],
    ['repeated keys behind a shared prefix', 'npm ERR! password:\nnpm ERR! '],
    ['repeated keys with indented values', 'password:\n  x\n'],
    ['keys whose next line is a long blank run', ' ', 'password:\n', 'x'],
    ['keys whose next line is a long prefix-like run', 'r', 'remote: password:\n', ': x'],
    ['quoted keys followed by line breaks', '\n', '"password":', 'x'],
    ['quoted keys followed by prefixed blank lines', '\nremote: ', '"password":', 'x'],
    ['quoted keys followed by long line prefixes', '\n' + 'r'.repeat(40) + ' ', '"password":', 'x'],
    ['quoted keys followed by serialized line breaks', '\\n', '"password":', 'x'],
    ['repeated quoted keys across line breaks', '"token"\n:\n'],
    ['bare keys followed by line breaks', '\n', 'password:', 'x'],
    ['repeated bare keys across line breaks', 'token=\n'],
    ['repeated escaped quotes in a header value', '\\"', 'Authorization: Digest a="'],
    ['repeated backslash runs before quotes', '\\\\\\"x', 'Authorization: Digest a="'],
    ['repeated unbalanced quotes', '"a', 'Authorization: '],
    ['quotes followed by blanks', '"    ', 'Authorization: '],
    ['repeated quoted parameters with escapes', 'a="b\\"c", ', 'Authorization: Digest '],
    ['a long run of tabs', '\t'],
    ['spaces after a line prefix', ' ', 'remote:', 'x'],
    ['spaces after a quote', ' ', '"', 'X-Foo-Token'],
    ['spaces before a vendor header colon', ' ', '\nX-Foo-Token', 'x'],
    ['repeated encoded headers', 'Authorization%3A%20'],
    ['repeated encoded keys', '%3Ftoken%3D'],
    ['encoded escapes', '%3F%3F%3Fa'],
    ['repeated value keys', '"value":"a",'],
    ['repeated name/value pairs', '{"name":"Authorization","value":'],
    ['an unterminated credential array', '"a",', '"authorization":['],
    ['repeated credential arrays', '"authorization":["a",'],
    ['repeated vendor headers', 'x-a-token: '],
    ['vendor-like dashed names', 'x-a-b-c-'],
    ['vendor-like names after line breaks', '\na-a-a-a-a-a-a-a-a-a-a-a-'],
    ['quoted vendor-like keys', '"a-a-a-a-a-a-a-a-a-a-a-a-'],
    ['folded lines that fail at the end', 'Authorization: x\n  a=b=b=b=b c'],
    ['repeated parameters on one folded line', 'a=b ', 'Authorization: x\n  '],
    ['repeated quoted parameters on one folded line', 'a="b",', 'Authorization: x\n  '],
    [
      'a long folded parameter line that fails at its end',
      'a=b ',
      'Authorization: x\n  ',
      'not a parameter',
    ],
    ['a long folded comma list that fails at its end', 'a=b,', 'Authorization: x\n  ', ' x y'],
  ])('scans %s in linear time', (_shape, unit, head = '', tail = '') => {
    const input = `${head}${unit.repeat(Math.ceil(SIZE / unit.length))}${tail}`;
    expect(timed(redactSecrets, input)).toBeLessThan(BOUND_MS);
    expect(timed(redactPii, input)).toBeLessThan(BOUND_MS);
  });
});

describe('token shapes redacted on main', () => {
  // Generated, not hand-written: every combination of a token shape with a preceding and following
  // context, kept where origin/main's redactAll removes the secret. The branch must remove it too.
  const corpus = JSON.parse(
    readFileSync(new URL('./redact.main-corpus.json', import.meta.url), 'utf8')
  ) as {
    // A token is prefix + body, stored apart so no vendor-shaped fake token sits in the repo.
    tokens: Array<[shape: string, prefix: string, body: string, secret: string]>;
    before: string[];
    after: string[];
    cases: Array<[token: number, before: number, after: number]>;
  };

  it('has a generated corpus', () => {
    expect(corpus.cases.length).toBeGreaterThan(4000);
  });

  it('still removes every secret that main removes', () => {
    const leaks = corpus.cases
      .map(([token, before, after]) => {
        const [shape, prefix, body, secret] = corpus.tokens[token];
        const input = `${corpus.before[before]}${prefix}${body}${corpus.after[after]}`;
        return { shape, input, output: redactAll(input), secret };
      })
      .filter(({ output, secret }) => output.includes(secret));

    expect(leaks).toEqual([]);
  });
});

describe('multi-megabyte lines', () => {
  // A worker's stderr line has no size limit. A backtracking regex over a run this long exhausted
  // the stack and threw; the token scans are now loops, and nothing may throw out of redaction.
  const MB = 1_000_000;
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));
  const tokens: Array<[string, string, string, string]> = [
    ['OpenAI', 'sk-', 'a', '[REDACTED_OPENAI_KEY]'],
    ['Anthropic', 'sk-ant-', 'a', '[REDACTED_ANTHROPIC_KEY]'],
    ['GitLab', 'glpat-', 'a', '[REDACTED_GITLAB_TOKEN]'],
    ['Slack', 'xoxb-', '1', '[REDACTED_SLACK_TOKEN]'],
    ['npm', 'npm_', 'a', '[REDACTED_NPM_TOKEN]'],
    ['Stripe', 'sk_live_', 'a', '[REDACTED_STRIPE_KEY]'],
    ['JWT', 'eyJaaaaaaaaaa.eyJbbbbbbbbbb.', 'c', '[REDACTED_JWT]'],
  ];

  for (const size of [8 * MB, 32 * MB]) {
    // The whole rule chain runs over each line, which takes seconds at this size.
    describe(`at ${size / MB} MB`, { timeout: 120_000 }, () => {
      it.each(tokens)('redacts one long %s token', (_vendor, prefix, filler, label) => {
        expect(redactSecrets(`key ${prefix}${fill(filler, size)} end`)).toBe(`key ${label} end`);
      });

      it.each([
        // A dashed prefix repeats into one long token that ends at its last word character.
        ['OpenAI', 'sk-', '[REDACTED_OPENAI_KEY]-'],
        ['Anthropic', 'sk-ant-', '[REDACTED_ANTHROPIC_KEY]-'],
        ['GitLab', 'glpat-', '[REDACTED_GITLAB_TOKEN]-'],
        ['Slack', 'xoxb-', '[REDACTED_SLACK_TOKEN]-'],
        // An underscore prefix never leaves a long enough body, so nothing is a token.
        ['npm', 'npm_', null],
        ['Stripe', 'sk_live_', null],
      ])('scans repeated %s prefixes without throwing', (_vendor, prefix, expected) => {
        const input = fill(prefix, size);
        expect(redactSecrets(input)).toBe(expected ?? input);
      });

      it('scans repeated JWT prefixes without throwing', () => {
        const input = fill('eyJ-', size);
        expect(redactSecrets(input)).toBe(input);
      });

      it.each([
        ['escaped quotes in a header value', 'Authorization: "', '\\"'],
        ['lone quotes in a header value', 'Authorization: ', '"a'],
        ['escapes in a key/value value', 'password=', '\\t'],
        ['escapes in a quoted JSON value', '"password":"', '\\"'],
        ['many folded parameters', 'Authorization: x\n  ', 'a=b '],
        ['many JSON array elements', '"authorization":[', '"a",'],
      ])('never throws or returns %s unredacted', (_shape, head, unit) => {
        const input = `${head}${fill(unit, size)}`;
        const redacted = redactAll(input);
        expect([withheldText(input), redactSecrets(input)]).toContain(redacted);
        expect(redacted).not.toBe(input);
      });
    });
  }
});

describe('fail-safe redaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('withholds the text, with its length, when redaction throws', () => {
    vi.spyOn(String.prototype, 'replace').mockImplementation(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });
    const input = 'Authorization: Digest response="FAKE_RESPONSE"';

    for (const redact of [redactSecrets, redactPii, redactAll]) {
      const redacted = redact(input);
      expect(redacted).toBe(
        `[REDACTED: ${input.length} characters withheld because redaction failed]`
      );
      expect(redacted).not.toContain('FAKE_RESPONSE');
    }
  });
});
