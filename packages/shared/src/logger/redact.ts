/**
 * String-based redaction: scans the serialized log line for secrets and PII.
 * Applied in the file transport as a defense-in-depth backstop for variadic
 * call sites that may embed secrets in message text or raw Error strings.
 * `redactSecrets` also guards text that leaves the process without passing a
 * log transport, such as exec failure messages.
 *
 * Also exports DEFAULT_REDACT_PATHS for structural (field-path) redaction
 * via pino/fast-redact.
 */

type RedactionReplacement = string | ((substring: string, ...args: string[]) => string);

const SECRET_KEY_NAMES =
  'authorization|api[_-]?key|token|password|passphrase|secret|access[_-]?token|refresh[_-]?token|client[_-]?secret';

/** Quoted (JSON) keys also cover credential headers serialized from header objects. */
const QUOTED_SECRET_KEY_NAMES = `${SECRET_KEY_NAMES}|proxy[_-]authorization|cookie|set[_-]cookie|x[_-]api[_-]key|x[_-]auth[_-]token|x[_-]emdash[_-]token|private[_-]token|x[_-]amz[_-]security[_-]token|x[_-]goog[_-]api[_-]key`;

/** Headers whose whole value is a credential, whatever scheme or format it uses. */
const CREDENTIAL_HEADER_NAMES = '(?:proxy-)?authorization|(?:set-)?cookie';

/**
 * The value of a credential header, up to the end of its line. Redaction runs on raw text and on
 * JSON-serialized log lines (where a line break is `\n`, or `\\n` one level deeper), so the value
 * stops at a raw line break and at any backslash run followed by `n` or `r`. It also stops at the
 * unescaped `"` that closes a JSON string; a quoted segment inside the value, such as Digest's
 * `username="alice"` (or `\"alice\"` once serialized), is consumed whole when it closes at the same
 * escape level it opened at. An opening quote followed by `,` `}` `]` `:` or the end of input is
 * the end of a JSON string, not a segment, so a serialized line stays valid JSON.
 *
 * Folded (obs-fold) continuation lines are not followed: RFC 9112 forbids senders to generate
 * them, and following indented lines would swallow ordinary text such as stack frames or YAML.
 *
 * Every token begins with a distinct character class, so matching stays linear.
 */
function credentialHeaderValue(stopChars = ''): string {
  const quotedSegment = String.raw`(?<q>\\*)"(?![,}\]:]|$)(?:[^"\\\r\n${stopChars}]|\\+[^\\"nr\r\n${stopChars}])*\k<q>"`;
  return String.raw`(?:[^\r\n\\"${stopChars}]+|\\+[^\\"nr\r\n${stopChars}]|${quotedSegment})+`;
}

/** A key/value value: one token, stopping at whitespace, delimiters, or a serialized line break. */
const SECRET_VALUE = String.raw`(?:[^\s,"'}\\]|\\+[^\\\s,"'}nr])+`;

const SECRET_PATTERNS: Array<[RegExp, RedactionReplacement]> = [
  // Any scheme://user:pass@ — covers postgres, mongodb, redis, mysql, amqp, https…
  // Runs first so a credential URL keeps its host instead of matching as `token:value`.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/?#@]+:[^\s@/?#]+@/gi, '$1[REDACTED_CREDENTIALS]@'],
  // JSON-quoted key/value: "key":"value", with escapes inside the value.
  [
    new RegExp(
      String.raw`"(${QUOTED_SECRET_KEY_NAMES})"([ \t]*:[ \t]*)"(?:[^"\\\r\n]|\\.)*"`,
      'gi'
    ),
    '"$1"$2"[REDACTED]"',
  ],
  // The same, one serialization level deeper: \"key\":\"value\" inside a JSON string.
  [
    new RegExp(
      String.raw`\\"(${QUOTED_SECRET_KEY_NAMES})\\"([ \t]*:[ \t]*)\\"(?:\\\\(?:\\.|[^"\\])|\\[^"\\]|[^"\\\r\n])*\\"`,
      'gi'
    ),
    (_match, keyName: string, separator: string) => `\\"${keyName}\\"${separator}\\"[REDACTED]\\"`,
  ],
  // Credential headers: the whole value is redacted, whatever the scheme (Basic, Bearer, Digest,
  // Negotiate, NTLM, AWS4-HMAC-SHA256, a quoted value…). Inside a single-quoted string, such as a
  // logged `curl -H 'Authorization: …' url`, the value also ends at the closing quote.
  [
    new RegExp(
      String.raw`(?<=')\b(${CREDENTIAL_HEADER_NAMES})([ \t]*:[ \t]*)${credentialHeaderValue("'")}`,
      'gi'
    ),
    '$1$2[REDACTED]',
  ],
  [
    new RegExp(
      String.raw`(?<!')\b(${CREDENTIAL_HEADER_NAMES})([ \t]*:[ \t]*)${credentialHeaderValue()}`,
      'gi'
    ),
    '$1$2[REDACTED]',
  ],
  // Unquoted key=value or key: value. An auth scheme word before the value is skipped so the
  // credential itself is redacted; nothing here crosses a line break.
  [
    new RegExp(
      String.raw`\b(${SECRET_KEY_NAMES})([ \t]*[:=][ \t]*)(?:(?:basic|bearer|token)[ \t]+)?${SECRET_VALUE}`,
      'gi'
    ),
    '$1$2[REDACTED]',
  ],
  // PEM blocks (private keys)
  [/-----BEGIN[^-\n]{1,40}-----[\s\S]+?-----END[^-\n]{1,40}-----/g, '[REDACTED_PEM_BLOCK]'],
  // Known token prefixes — order matters: vendor-specific before generic
  [/\bgh[oprsu]_[A-Za-z0-9]{36,255}\b/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{22,255}\b/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_GITLAB_TOKEN]'],
  [/\bnpm_[A-Za-z0-9]{36,}\b/g, '[REDACTED_NPM_TOKEN]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_STRIPE_KEY]'],
  [/\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_ANTHROPIC_KEY]'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_OPENAI_KEY]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g, '[REDACTED_SLACK_TOKEN]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
];

const PII_PATTERNS: Array<[RegExp, RedactionReplacement]> = [
  [/\b(git|hg|svn)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1@[REDACTED_HOST]'],
  [/\b(?:[A-F0-9]{2}:){5}[A-F0-9]{2}\b/gi, '[REDACTED_MAC]'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[REDACTED_IP]'],
  [/\b(?:[A-F0-9]{1,4}:){2,7}[A-F0-9]{1,4}\b/gi, '[REDACTED_IP]'],
  [/\/Users\/[^\s/]+/gi, '/Users/[REDACTED_USER]'],
  [/\/home\/[^\s/]+/g, '/home/[REDACTED_USER]'],
  [/[A-Z]:\\Users\\[^\s\\]+/gi, (match) => `${match.slice(0, 9)}[REDACTED_USER]`],
];

function applyRedactions(value: string, patterns: Array<[RegExp, RedactionReplacement]>): string {
  return patterns.reduce(
    (redacted, [pattern, replacement]) => redacted.replace(pattern, replacement as string),
    value
  );
}

export function redactSecrets(value: string): string {
  return applyRedactions(value, SECRET_PATTERNS);
}

export function redactPii(value: string): string {
  return applyRedactions(value, PII_PATTERNS);
}

export function redactAll(value: string): string {
  return redactPii(redactSecrets(value));
}

/**
 * Field-path list for structural (pino/fast-redact) redaction.
 * Redacts well-known sensitive field names from structured log objects.
 * Used as the `redact` option in createPinoLogger.
 */
export const DEFAULT_REDACT_PATHS: string[] = [
  'token',
  'password',
  'secret',
  'passphrase',
  '*.token',
  '*.password',
  '*.secret',
  '*.passphrase',
  'authorization',
  'req.headers.authorization',
  'request.headers.authorization',
  '*.authorization',
  'set-cookie',
  'headers["set-cookie"]',
  // Credential headers, as a top-level field or inside a field such as `headers`. fast-redact
  // matches keys case-sensitively and each wildcard costs time on every log call, so only the
  // lowercase and canonical forms one level deep are listed; other casings and deeper nesting are
  // left to the string scan, which matches these keys case-insensitively at any depth.
  '*.Authorization',
  '["proxy-authorization"]',
  '*["proxy-authorization"]',
  '*["Proxy-Authorization"]',
  'cookie',
  '*.cookie',
  '*.Cookie',
  '*["set-cookie"]',
  '*["Set-Cookie"]',
  '["x-api-key"]',
  '*["x-api-key"]',
  '["x-auth-token"]',
  '*["x-auth-token"]',
  '["x-emdash-token"]',
  '*["x-emdash-token"]',
  '["private-token"]',
  '*["private-token"]',
  'apiKey',
  'api_key',
  '*.apiKey',
  '*.api_key',
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  '*.accessToken',
  '*.access_token',
  '*.refreshToken',
  '*.refresh_token',
  'clientSecret',
  'client_secret',
  '*.clientSecret',
  '*.client_secret',
  'sessionToken',
  'session_token',
  '*.sessionToken',
  '*.session_token',
];
