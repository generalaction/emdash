import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { measureGrowth } from '../testing/measure-growth';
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

  it('redacts a password-only credential URL', () => {
    expect(redactSecrets('redis://:pw@cache:6379')).toBe(
      'redis://[REDACTED_CREDENTIALS]@cache:6379'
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

  it('keeps diagnostic path tails and redacts host and AWS labels', () => {
    const redacted = redactAll(
      [
        'win C:\\Users\\carol\\repo',
        'remote git@github.com',
        'AKIAABCDEFGHIJKLMNOP',
        'mac /Users/alice/projects/emdash',
        'linux /home/bob/work/repo',
      ].join('\n')
    );

    expect(redacted).toContain('C:\\Users\\[REDACTED_USER]\\repo');
    expect(redacted).toContain('git@[REDACTED_HOST]');
    expect(redacted).toContain('[REDACTED_AWS_KEY]');
    expect(redacted).toContain('/Users/[REDACTED_USER]/projects/emdash');
    expect(redacted).toContain('/home/[REDACTED_USER]/work/repo');
  });

  it('masks a bare home directory in a serialized line without breaking JSON', () => {
    const line = JSON.stringify({ p: '/home/alice', n: 1 });
    const redacted = redactAll(line);
    expect(redacted).not.toContain('alice');
    expect(JSON.parse(redacted)).toEqual({ p: '/home/[REDACTED_USER]', n: 1 });
  });

  it('masks Windows user names in serialized lines', () => {
    for (const user of ['bob', "O'Brien"]) {
      const line = JSON.stringify({ p: `C:\\Users\\${user}\\x` });
      const redacted = redactAll(line);
      expect(redacted).not.toContain(user);
      expect(JSON.parse(redacted)).toEqual({ p: 'C:\\Users\\[REDACTED_USER]\\x' });
    }
  });

  it('redacts IPv4 addresses', () => {
    expect(redactPii('192.168.1.25')).toContain('[REDACTED_IP]');
  });
});

describe('IP and MAC addresses', () => {
  it.each([
    ['full form', '2001:0db8:0000:0000:0000:0000:0000:0001', '[REDACTED_IP]'],
    ['full form, upper case', '2001:0DB8:85A3:0000:0000:8A2E:0370:7334', '[REDACTED_IP]'],
    ['full form with two-digit groups', '1:22:33:44:55:66:77:88', '[REDACTED_IP]'],
    ['loopback', '::1', '[REDACTED_IP]'],
    ['compressed', '2001:db8::1', '[REDACTED_IP]'],
    ['compressed, upper case', '2001:DB8::A', '[REDACTED_IP]'],
    ['trailing compression', 'fe80::', '[REDACTED_IP]'],
    ['IPv4-mapped', '::ffff:192.0.2.1', '[REDACTED_IP]'],
    ['IPv4-embedded', '64:ff9b::192.0.2.1', '[REDACTED_IP]'],
    ['full form with an IPv4 tail', '0:0:0:0:0:ffff:192.0.2.1', '[REDACTED_IP]'],
    ['zone', 'fe80::1%eth0', '[REDACTED_IP]'],
    ['URI-encoded zone', 'fe80::1%25eth0', '[REDACTED_IP]'],
    ['bracketed with a port', '[2001:db8::1]:22', '[REDACTED_IP]:22'],
    ['bracketed with a zone and a port', '[fe80::1%eth0]:22', '[REDACTED_IP]:22'],
    ['bracketed unspecified address', '[::]:3000', '[REDACTED_IP]:3000'],
    ['quoted unspecified address', '"host":"::"', '"host":"[REDACTED_IP]"'],
    ['IPv4', '192.0.2.1', '[REDACTED_IP]'],
    ['IPv4 with a port', '192.0.2.1:22', '[REDACTED_IP]:22'],
    ['IPv4 ending a sentence', 'from 192.0.2.1.', 'from [REDACTED_IP].'],
    ['IPv6 ending a sentence', 'from 2001:db8::1.', 'from [REDACTED_IP].'],
    ['IPv6 before a colon', 'host fe80::1: unreachable', 'host [REDACTED_IP]: unreachable'],
    [
      'SSH connect failure',
      'connect to h port 22 failed: IPv4 192.0.2.10 connection refused (ECONNREFUSED); IPv6 2001:db8::1 network unreachable (ENETUNREACH)',
      'connect to h port 22 failed: IPv4 [REDACTED_IP] connection refused (ECONNREFUSED); IPv6 [REDACTED_IP] network unreachable (ENETUNREACH)',
    ],
    ['MAC address, as a MAC', 'ether aa:bb:cc:dd:ee:ff up', 'ether [REDACTED_MAC] up'],
    ['MAC after a word and colon', 'mac:aa:bb:cc:dd:ee:ff', 'mac:[REDACTED_MAC]'],
    ['MAC after node and colon', 'node:aa:bb:cc:dd:ee:ff', 'node:[REDACTED_MAC]'],
    ['MAC after device and colon', 'device:aa:bb:cc:dd:ee:ff', 'device:[REDACTED_MAC]'],
    ['MAC after interface and colon', 'interface:aa:bb:cc:dd:ee:ff', 'interface:[REDACTED_MAC]'],
    ['MAC after source and colon', 'source:aa:bb:cc:dd:ee:ff', 'source:[REDACTED_MAC]'],
    [
      'MAC after an escaped newline and IPv4 after a control escape',
      JSON.stringify({ mac: 'x\naa:bb:cc:dd:ee:ff', ip: '\u000b10.0.0.1' }),
      '{"mac":"x\\n[REDACTED_MAC]","ip":"\\u000b[REDACTED_IP]"}',
    ],
    [
      'IPv4 after an escaped form feed or backspace',
      JSON.stringify({ a: '\f10.0.0.1', b: '\b10.0.0.2' }),
      '{"a":"\\f[REDACTED_IP]","b":"\\b[REDACTED_IP]"}',
    ],
    // Unbracketed ports, as Node's net.connect errors print them.
    [
      'full form with a port',
      'connect ECONNREFUSED 2001:0db8:0000:0000:0000:0000:0000:0001:22',
      // `0db8:…:0001:22` after a `2001:` key is also a full address: ambiguous, so all is masked.
      'connect ECONNREFUSED [REDACTED_IP]',
    ],
    ['two-digit groups with a port', '1:22:33:44:55:66:77:88:22', '[REDACTED_IP]'],
    ['IPv4-mapped with a port', '::ffff:192.0.2.1:22', '[REDACTED_IP]:22'],
    ['IPv4-embedded with a port', '64:ff9b::192.0.2.1:22', '[REDACTED_IP]:22'],
    ['full form with an IPv4 tail and a port', '0:0:0:0:0:ffff:192.0.2.1:22', '[REDACTED_IP]:22'],
    ['loopback with a port (ambiguous, masked whole)', '::1:22', '[REDACTED_IP]'],
    ['Node wildcard listen form', 'listen :::3000', 'listen [REDACTED_IP]'],
    // A key before the address, without a space.
    ['full form after key:', 'host:2001:0db8:0000:0000:0000:0000:0000:0001', 'host:[REDACTED_IP]'],
    ['compressed after key:', 'host:2001:db8::1', 'host:[REDACTED_IP]'],
    ['zone after key:', 'host:fe80::1%eth0', 'host:[REDACTED_IP]'],
    ['IPv4-embedded after key:', 'host:64:ff9b::192.0.2.1', 'host:[REDACTED_IP]'],
    ['after a hex key fragment', 'id:2001:db8::1', 'id:[REDACTED_IP]'],
    // Line starts inside JSON-serialized text.
    [
      'after a serialized line break',
      JSON.stringify({ msg: 'failed:\n2001:db8::1' }),
      '{"msg":"failed:\\n[REDACTED_IP]"}',
    ],
    [
      'after a serialized tab',
      JSON.stringify({ msg: 'failed:\t::ffff:192.0.2.1' }),
      '{"msg":"failed:\\t[REDACTED_IP]"}',
    ],
    [
      'IPv4 after a serialized carriage return',
      JSON.stringify({ msg: 'failed:\r192.0.2.1' }),
      '{"msg":"failed:\\r[REDACTED_IP]"}',
    ],
    [
      'doubly serialized quoted unspecified address',
      JSON.stringify({ msg: '{"host":"::"}' }),
      '{"msg":"{\\"host\\":\\"[REDACTED_IP]\\"}"}',
    ],
    [
      'trailing compression before a colon',
      'host fe80::: unreachable',
      'host [REDACTED_IP] unreachable',
    ],
    ['zone ending a sentence', 'from fe80::1%eth0.', 'from [REDACTED_IP].'],
    ['IPv6 after a full stop', 'Error.2001:db8::1', 'Error.[REDACTED_IP]'],
    ['IPv4 after a full stop', 'Error.192.0.2.1', 'Error.[REDACTED_IP]'],
  ])('masks %s whole', (_form, input, expected) => {
    expect(redactPii(input)).toBe(expected);
    expect(redactAll(input)).toBe(expected);
  });

  it.each([
    ['a time', 'at 12:30:45'],
    ['a time with fractions', 'at 01:02:03.456'],
    ['a date with a time', '2026-11-29T12:30:45.123Z'],
    ['a date with a time and a space', '2026-11-29 12:30:45'],
    ['a C++ path', 'std::vector<int>'],
    ['a Rust path', 'a::b::c'],
    ['a hex-only Rust path chain', 'fe::ab::cd'],
    ['a CSS pseudo-element', 'a::before { content: "" }'],
    ['a bare double colon in code', 'x :: Int'],
    ['a time with milliseconds after a colon', 'at 12:30:45:123'],
    ['colon-separated words', 'a:b:c'],
    ['a scope string', 'scope:read:user'],
    ['colon-separated numbers', '1:2:3'],
    ['hex words joined by single colons', 'add:bad:cafe'],
    ['a hex colour', 'color: #ff00aa;'],
    ['a version string', 'v1.2.14 and 24.22.3'],
    ['a four-part version with a large part', '10.0.19041.1'],
    ['an OID', '1.3.6.1.4.1.311'],
    ['out-of-range IPv4-like text', '999.1.1.1'],
    ['a UUID', '8f14e45f-ceea-467a-9575-7b9fb4dcd5c4'],
    ['a git hash', '38847cc8331cf5d4f2b1a4e0f6c7d8e9a0b1c2d3'],
    ['JSON', '{"a":1,"b":2}'],
    ['seven IPv6-like groups', '1:2:3:4:5:6:7'],
    ['two compressions', '2001::db8::1'],
  ])('leaves %s alone', (_form, input) => {
    expect(redactPii(input)).toBe(input);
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

  it('redacts from the first BEGIN line to the next END line, as v1.2.13 did', () => {
    expect(redactSecrets(`-----BEGIN CERTIFICATE-----\nMIIB\n${key}\nafter`)).toBe(
      '[REDACTED_PEM_BLOCK]\nafter'
    );
  });

  it('leaves dashed text that is not a PEM block alone', () => {
    const text = '-----BEGIN-----\n----- not a key -----\n-----END X-----';
    expect(redactSecrets(text)).toBe(text);
  });

  it.each([
    [
      'a comment line with dash runs',
      [
        armor('BEGIN', 'PGP MESSAGE'),
        'Comment: ----- exported -----',
        '',
        'FAKEPGPBODY',
        armor('END', 'PGP MESSAGE'),
      ],
    ],
    [
      'a dashed divider',
      [
        armor('BEGIN', 'PRIVATE KEY'),
        'FAKEKEYPART',
        '----------',
        'FAKEKEYPART',
        armor('END', 'PRIVATE KEY'),
      ],
    ],
    [
      'a dash run joined to the END line',
      [armor('BEGIN', 'PRIVATE KEY'), `FAKEKEYPART-${armor('END', 'PRIVATE KEY')}`],
    ],
    [
      'a dash run that looks like an END line without a label',
      [
        armor('BEGIN', 'PRIVATE KEY'),
        'FAKEKEYPART-----END-----',
        'FAKEKEYPART',
        armor('END', 'PRIVATE KEY'),
      ],
    ],
  ])('redacts a block with %s, raw and serialized', (_shape, lines) => {
    const block = lines.join('\n');
    expect(redactSecrets(`before\n${block}\nafter`)).toBe('before\n[REDACTED_PEM_BLOCK]\nafter');
    const line = JSON.stringify({ msg: `before\n${block}\nafter`, n: 1 });
    expect(JSON.parse(redactAll(line))).toEqual({
      msg: 'before\n[REDACTED_PEM_BLOCK]\nafter',
      n: 1,
    });
    const nested = JSON.stringify({ msg: JSON.stringify({ key: block }) });
    expect(JSON.parse(redactAll(nested))).toEqual({
      msg: JSON.stringify({ key: '[REDACTED_PEM_BLOCK]' }),
    });
  });

  // Unlike v1.2.13, which wrote a BEGIN line with no END line after it in full: the block runs to
  // the end of the enclosing JSON string (the first unescaped quote), or of the text.
  it('redacts a BEGIN line with no END line up to the end of its string', () => {
    const truncated = `${armor('BEGIN', 'PRIVATE KEY')}\nFAKEKEYPART\nFAKEKEYPART`;
    expect(redactSecrets(`key: ${truncated}`)).toBe('key: [REDACTED_PEM_BLOCK]');
    const line = JSON.stringify({ msg: `key "a": ${truncated}`, other: 'kept', n: 1 });
    expect(JSON.parse(redactAll(line))).toEqual({
      msg: 'key "a": [REDACTED_PEM_BLOCK]',
      other: 'kept',
      n: 1,
    });
    const quoted = JSON.stringify({ msg: `${truncated}\n"quoted" \\ tail`, other: 'kept' });
    expect(JSON.parse(redactAll(quoted))).toEqual({ msg: '[REDACTED_PEM_BLOCK]', other: 'kept' });
  });

  // v1.2.13's PEM rule, verbatim (`-----BEGIN[^-\n]{1,40}-----[\s\S]+?-----END[^-\n]{1,40}-----`),
  // with the unterminated-block rule above as the alternative when no END line follows: the
  // reference the linear scan must reproduce on any input. Quadratic, so only for short inputs.
  const REFERENCE_PEM =
    /-----BEGIN[^-\n]{1,40}-----(?:[\s\S]+?-----END[^-\n]{1,40}-----|(?:[^"\\]|\\[\s\S]?)*)/g;
  const referencePem = (value: string) => value.replace(REFERENCE_PEM, '[REDACTED_PEM_BLOCK]');

  it('matches the v1.2.13 rule on generated armor-like text, raw and serialized', () => {
    const pieces = [
      '-----',
      '-',
      '-----BEGIN',
      '-----END',
      'BEGIN',
      'END',
      ' K',
      ' L',
      ' '.repeat(41),
      'x',
      '\n',
      '\r',
      '\\',
      '"',
      '-----BEGIN K-----',
      '-----END K-----',
    ];
    let state = 7;
    const next = () => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return state / 2 ** 32;
    };
    const mismatches: string[] = [];
    for (let i = 0; i < 20_000 && mismatches.length < 5; i++) {
      let input = '';
      for (let n = 1 + Math.floor(next() * 12); n > 0; n--)
        input += pieces[Math.floor(next() * pieces.length)];
      for (const text of [input, JSON.stringify(input)]) {
        if (redactSecrets(text) !== referencePem(text)) mismatches.push(text);
      }
    }
    expect(mismatches).toEqual([]);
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

  it('keeps the stack trace of an error message that ends in a key', () => {
    const trace = [
      'Error: token:',
      '    at foo (x.ts:1:1)',
      '    at async bar (/app/y.js:20:5)',
      '    at new Baz (z.ts:3:9)',
      '    at x.ts:4:2',
    ].join('\n');
    const prefixed = [
      'remote: password:',
      'remote:     at foo (x.ts:1:1)',
      'remote:     at bar (y.ts:2:2)',
    ].join('\n');
    for (const input of [trace, prefixed]) {
      expect(redactSecrets(input)).toBe(input);
      expect(redactAll(JSON.stringify({ msg: input }))).toBe(JSON.stringify({ msg: input }));
    }
  });

  // Generated: key lines, line prefixes, and V8 frame forms; no frame is ever taken as the value.
  const frameKeys = ['Error: token:', 'password:', 'Authorization:', 'X-Api-Token:'];
  const framePrefixes = ['', 'remote: ', 'npm ERR! '];
  const frames = [
    'at foo (x.ts:1:1)',
    'at async bar (/app/y.js:20:5)',
    'at new Baz (z.ts:3:9)',
    'at x.ts:4:2',
    'at Object.<anonymous> (/app/x.js:1:1)',
    'at node:internal/main:10:3',
    'at <anonymous>',
  ];
  it.each(
    frameKeys.flatMap((key) =>
      framePrefixes.flatMap((prefix) =>
        frames.map((frame) => `${prefix}${key}\n${prefix}    ${frame}`)
      )
    )
  )('keeps a stack frame after a key line: %j', (input) => {
    expect(redactSecrets(input)).toBe(input);
    expect(redactAll(JSON.stringify({ msg: input }))).toBe(JSON.stringify({ msg: input }));
  });

  it('still redacts a value that only starts with "at", and a value after a key without a frame', () => {
    expect(redactSecrets('password:\n  at least eight characters')).toBe('password:\n  [REDACTED]');
    expect(redactSecrets('password:\n  at foo x.ts:1:1')).toBe('password:\n  [REDACTED]');
    expect(redactSecrets('Error: token:\n    FAKE_SECRET_VALUE\n    at foo (x.ts:1:1)')).toBe(
      'Error: token:\n    [REDACTED]\n    at foo (x.ts:1:1)'
    );
  });

  it('keeps prose after a key line that ends in a scheme word', () => {
    expect(redactSecrets('Authorization: Bearer\nnext line of prose')).toBe(
      'Authorization: [REDACTED]\nnext line of prose'
    );
  });
});

describe('redaction time on adversarial input', () => {
  // Growth, not a fixed time: each shape runs at SMALL and at GROWTH times SMALL characters. A
  // linear scan takes about GROWTH times as long on the larger input; a quadratic one about GROWTH
  // squared (16), and seconds at this size. Time is the CPU time this process used, not wall time,
  // so a slower machine scales both sides alike and preemption on a busy one is not counted (with
  // wall time, a small run fits in one time slice while a large one is preempted, which inflated the
  // ratio up to fourfold on a shared core). Vitest runs each test file in its own process.
  const SMALL = 16_000;
  const GROWTH = 4;
  // 2.25x above linear (GROWTH) and 1.8x below quadratic (GROWTH squared).
  const MAX_RATIO = 9;
  //
  // measureGrowth repeats the call until a sample is long enough for the CPU clock (on Windows it
  // ticks every 15.6 ms, so one 16,000-character run reads 0 ms), so no noise floor is needed: the
  // small time it divides by is never near zero. Where the clock is fine, 5 ms samples keep a
  // shared CI runner's scheduling noise small next to the measured time.
  const MIN_SAMPLE_MS = 5;
  const SAMPLES = 3;

  it.each([
    ['repeated BEGIN lines', '-----BEGIN X-----'],
    ['repeated BEGIN lines without labels', '-----BEGIN'],
    ['BEGIN lines and dashes', '-----BEGIN X----------'],
    ['BEGIN lines followed by dash runs', '-----BEGIN X-----\n-----\n'],
    ['BEGIN lines each ended by a quote', '-----BEGIN X-----a"'],
    ['BEGIN lines each ended by an escaped quote', '-----BEGIN X-----a\\"'],
    ['END-like runs without a label after a BEGIN line', '-----END-----', '-----BEGIN X-----'],
    ['END-like runs with an overlong label', `-----END ${'a'.repeat(41)}`, '-----BEGIN X-----'],
    ['backslash runs after a BEGIN line', '\\', '-----BEGIN X-----'],
    ['blocks with dashed dividers', '-----BEGIN X-----\n----------\n-----END X-----\n'],
    ['blocks with dashed comments', '-----BEGIN X-----\nComment: -----\na\n-----END X-----'],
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
    ['repeated keys before serialized carriage returns', 'password:\\r\\r\\r\\n'],
    ['a key before a long run of serialized carriage returns', '\\r', 'password:', 'x'],
    [
      'a key before a long run of serialized carriage returns and a line feed',
      '\\r',
      'password:',
      '\\nx',
    ],
    ['a key before a long run of carriage returns', '\r', 'password:', 'x'],
    ['a key before a long run of carriage returns and a line feed', '\r', 'password:', '\nx'],
    ['repeated keys before carriage-return runs', 'password:\r\r\r\nx\n'],
    ['repeated keys before carriage-return runs without a line feed', 'password:\r\r\r'],
    ['repeated keys followed by stack frames', 'Error: token:\n    at foo (x.ts:1:1)\n'],
    ['a long stack-frame location', 'a', 'password:\n    at foo (', ':1:1)'],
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
    ['a long run of colons', ':'],
    ['a long run of hex digits', 'a'],
    ['repeated hex groups', 'a:'],
    ['repeated double colons', '::'],
    ['repeated four-digit groups', 'abcd:'],
    ['repeated dotted digits', '1.'],
    ['repeated IPv4-like tails', '::ffff:1.2.3.'],
    ['repeated zones', 'fe80::1%a'],
    ['repeated bracketed addresses', '[::1]:'],
    ['repeated valid addresses', '2001:db8::1 '],
    ['hex groups and colons ending in a port', 'a:', '', '1:22'],
    ['four-digit groups ending in a port', 'abcd:', '', '1:22'],
    ['repeated addresses with ports', '1:2:3:4:5:6:7:8:22 '],
    ['repeated keys before addresses', 'host:2001:db8::1 '],
    ['repeated serialized line breaks before addresses', '\\n2001:db8::1'],
    ['digits and colons ending in a port', '1:', '', ':22'],
  ])(
    'scans %s in linear time',
    (_shape, unit, head = '', tail = '') => {
      // Built once per size so the timed work is the redactor alone.
      const inputs = new Map<number, string>();
      const make = (size: number) => {
        const input = `${head}${unit.repeat(Math.ceil(size / unit.length))}${tail}`;
        inputs.set(size, input);
        return input;
      };
      make(SMALL);
      make(SMALL * GROWTH);
      // One measurement runs both redactors on each input, so a shape is calibrated and sampled
      // once, not twice. A scan that turns quadratic in either shows in the sum: at 64,000
      // characters it takes seconds, far more than the other's linear time.
      const growth = measureGrowth(
        (size) => {
          const input = inputs.get(size) ?? make(size);
          redactSecrets(input);
          redactPii(input);
        },
        { size: SMALL, factor: GROWTH, samples: SAMPLES, minSampleMs: MIN_SAMPLE_MS }
      );
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(MAX_RATIO);
    },
    // A regression fails on the ratio; the timeout only stops one that is far slower.
    60_000
  );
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

// Each case runs the whole rule chain over 8 MB, which takes seconds on a slow runner.
describe('multi-megabyte lines', { timeout: 60_000 }, () => {
  // A worker's stderr line has no size limit. A backtracking regex over one long run exhausted V8's
  // stack and threw; the token scans are now loops, and nothing may throw out of redaction. Each
  // case below threw before the fix it covers. They first throw between 5 and 7 MB depending on the
  // shape (none do at 4 MB), so 8 MB is the smallest size that fails for all of them.
  const SIZE = 8_000_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(SIZE / unit.length));

  it.each([
    ['OpenAI', 'sk-', 'a', '[REDACTED_OPENAI_KEY]'],
    ['Anthropic', 'sk-ant-', 'a', '[REDACTED_ANTHROPIC_KEY]'],
    ['GitLab', 'glpat-', 'a', '[REDACTED_GITLAB_TOKEN]'],
    ['Slack', 'xoxb-', '1', '[REDACTED_SLACK_TOKEN]'],
    ['npm', 'npm_', 'a', '[REDACTED_NPM_TOKEN]'],
    ['Stripe', 'sk_live_', 'a', '[REDACTED_STRIPE_KEY]'],
    ['JWT', 'eyJaaaaaaaaaa.eyJbbbbbbbbbb.', 'c', '[REDACTED_JWT]'],
  ])('redacts one long %s token', (_vendor, prefix, filler, label) => {
    expect(redactSecrets(`key ${prefix}${fill(filler)} end`)).toBe(`key ${label} end`);
  });

  it.each([
    ['colons', ':'],
    ['hex groups', 'a:'],
    ['double colons', '::'],
    ['dotted digits', '1.'],
    ['valid addresses', '2001:db8::1 '],
  ])('scans a long run of %s for IP addresses without throwing', (_shape, unit) => {
    const input = fill(unit);
    const redacted = redactPii(input);
    expect(redacted).not.toBe(withheldText(input));
    expect(redacted).not.toMatch(/2001:db8/);
  });

  it.each([
    ['carriage returns', ''],
    ['carriage returns and a line feed', '\nFAKE_VALUE'],
  ])('scans a key before a long run of %s without withholding', (_shape, tail) => {
    const input = `password:${fill('\r')}${tail}`;
    const redacted = redactSecrets(input);
    expect(redacted).not.toBe(withheldText(input));
    expect(redacted.startsWith('password:\r')).toBe(true);
    expect(redacted).not.toContain('FAKE_VALUE');
  });

  it('scans repeated token prefixes without throwing', () => {
    // A dashed prefix repeats into one long token that ends at its last word character.
    expect(redactSecrets(fill('sk-'))).toBe('[REDACTED_OPENAI_KEY]-');
  });

  it.each([
    ['escaped quotes in a header value', 'Authorization: "', '\\"'],
    ['many JSON array elements', '"authorization":[', '"a",'],
    ['escapes in a key/value value', 'password=', '\\t'],
    // JSON whitespace after a key costs a regex stack entry per serialized escape.
    ['serialized carriage returns after a key', 'password:', '\\r'],
    ['serialized carriage returns and a line feed after a key', 'password:', '\\r', '\\nx'],
  ])('withholds, rather than throws on or returns, %s', (_shape, head, unit, tail = '') => {
    const input = `${head}${fill(unit)}${tail}`;
    expect(redactAll(input)).toBe(withheldText(input));
  });
});

describe('serialized line breaks after a key', () => {
  it.each([
    ['carriage returns', '\\r'],
    ['double-escaped carriage returns', '\\\\r'],
  ])('scans a long run of serialized %s without withholding the line', (_shape, unit) => {
    const input = `password:${unit.repeat(100_000)}x`;
    expect(redactSecrets(input)).toBe(input);
  });

  it.each([
    ['carriage returns', '\r', '\n'],
    ['serialized carriage returns', '\\r', '\\n'],
  ])('redacts the value after a long run of %s and a line feed', (_shape, unit, lineFeed) => {
    const breaks = `${unit.repeat(100_000)}${lineFeed}`;
    expect(redactSecrets(`password:${breaks}FAKE_VALUE`)).toBe(`password:${breaks}[REDACTED]`);
  });

  // A run of carriage returns before a line feed is one line ending, as terminal output writes it
  // (`\r\r\n`), raw or serialized; a lone `\r` or `\n` is a break on its own, and two line feeds
  // are a blank line, which ends the lookahead.
  it.each([
    ['password:\r\r\nFAKE_VALUE', 'password:\r\r\n[REDACTED]'],
    ['password:\r\r\r\r\n  FAKE_VALUE', 'password:\r\r\r\r\n  [REDACTED]'],
    ['password\r\r\n:\r\r\nFAKE_VALUE', 'password\r\r\n:\r\r\n[REDACTED]'],
    ['Authorization:\r\r\n  Bearer FAKE_VALUE', 'Authorization:\r\r\n  [REDACTED]'],
    ['remote: password:\r\r\nremote:   FAKE_VALUE', 'remote: password:\r\r\nremote:   [REDACTED]'],
    // Unchanged: a lone `\r`, `\r` runs and `\n\r` without a line feed after them, blank lines.
    ['password:\rFAKE_VALUE', 'password:\r[REDACTED]'],
    ['password:\r\nFAKE_VALUE', 'password:\r\n[REDACTED]'],
    ['password:\r\rFAKE_VALUE', 'password:\r\rFAKE_VALUE'],
    ['password:\r\r\r', 'password:\r\r\r'],
    ['password:\n\rFAKE_VALUE', 'password:\n\rFAKE_VALUE'],
    ['password:\n\nFAKE_VALUE', 'password:\n\nFAKE_VALUE'],
    ['password:\r\n\r\nFAKE_VALUE', 'password:\r\n\r\nFAKE_VALUE'],
    ['password:\r\r\n\r\r\nFAKE_VALUE', 'password:\r\r\n\r\r\nFAKE_VALUE'],
  ])('reads carriage-return runs before a line feed as one break: %j', (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
    expect(JSON.parse(redactSecrets(JSON.stringify({ msg: input })))).toEqual({ msg: expected });
  });

  // Every CRLF layout redacts the same with longer carriage-return runs before its line feeds.
  it.each([
    'password:\r\nFAKE_VALUE',
    'password:\r\n  FAKE_VALUE',
    'password\r\n:\r\nFAKE_VALUE',
    'password:\r\n  "FAKE_VALUE"',
    'config:\r\n  password: "FAKE_VALUE"\r\n  other: x',
    '{\r\n  "token" :\r\n    "FAKE_VALUE"\r\n}',
    'Authorization:\r\n  Digest FAKE_VALUE',
    'npm ERR! password:\r\nnpm ERR! FAKE_VALUE',
    'Error: token:\r\n    at foo (x.ts:1:1)',
    'Missing token:\r\nnext line of prose',
  ])('redacts %j the same with \\r runs before each \\n', (input) => {
    const crlf = redactSecrets(input);
    for (const run of ['\r\r', '\r\r\r\r']) {
      const longer = input.replaceAll('\r\n', `${run}\n`);
      const expected = crlf.replaceAll('\r\n', `${run}\n`);
      expect(redactSecrets(longer)).toBe(expected);
      expect(JSON.parse(redactSecrets(JSON.stringify({ msg: longer })))).toEqual({
        msg: expected,
      });
    }
  });

  // The serialized form of each input must redact as the raw form does, at any escape level.
  it.each([
    'password:\r\r\nFAKE_VALUE',
    'password:\r\r\n  FAKE_VALUE',
    'password:\r\r\r\nFAKE_VALUE',
    'password:\r\rFAKE_VALUE',
    'password:\r\nFAKE_VALUE',
    'password:\r\n  FAKE_VALUE',
    'password:\rFAKE_VALUE',
    'password\r\n:\r\nFAKE_VALUE',
    'token:\r\n\r\nFAKE_VALUE',
    'Authorization:\r\r\n  Bearer FAKE_VALUE',
    'remote: password:\r\r\nremote:   FAKE_VALUE',
  ])('treats serialized line breaks as the raw ones: %j', (input) => {
    expect(JSON.parse(redactSecrets(JSON.stringify({ msg: input })))).toEqual({
      msg: redactSecrets(input),
    });
    const nested = JSON.stringify({ msg: JSON.stringify({ msg: input }) });
    expect(JSON.parse(JSON.parse(redactSecrets(nested)).msg)).toEqual({
      msg: redactSecrets(input),
    });
  });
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
