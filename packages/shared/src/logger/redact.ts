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

/** A pattern and its replacement, or a function for what a regex cannot match in linear time. */
type Redaction = [RegExp, RedactionReplacement] | ((value: string) => string);

/**
 * `(?:plain|special)*` written as `plain*(?:(?:special)plain*)*`. V8 runs a plain character-class
 * loop without growing its backtracking stack, but a loop over an alternation pushes an entry per
 * iteration and throws on a multi-megabyte run. `plain` is one character class and every `special`
 * alternative starts with a character outside it, so the unrolled form matches the same text with
 * one split. Only the specials (escapes) still cost a stack entry each.
 */
function unrolled(plain: string, special: string): string {
  return String.raw`${plain}*(?:(?:${special})${plain}*)*`;
}

/** `(?:plain|special)+`, unrolled the same way. */
function unrolledPlus(plain: string, special: string): string {
  return String.raw`(?=${plain}|${special})${unrolled(plain, special)}`;
}

/**
 * Where a key or token may start: a word boundary (`WORD_START`, which marks the place in each
 * pattern), or just after a JSON escape of whitespace (`\n`, `\r`, `\t`, `\f`, `\b`, or `\u00XX` for
 * a whitespace character), which `\b` does not see as one. Checking for the escape slows every
 * pattern, so the patterns check for it only on text where an escape is followed by a name.
 */
const WORD_START = String.raw`\b(?:)`;
const ESCAPED_SPACE = String.raw`\\(?:[bfnrt]|u00(?:0[89a-dA-D]|20|[aA]0|85))`;
const KEY_START = String.raw`(?:\b|(?<=${ESCAPED_SPACE}))`;
const ESCAPED_SPACE_END = new RegExp(`${ESCAPED_SPACE}$`);
const afterEscapedSpace = (pattern: RegExp): RegExp =>
  new RegExp(pattern.source.replaceAll(WORD_START, KEY_START), pattern.flags);

/** Whether a key or token starting at `index` starts where `KEY_START` matches. */
function isKeyStart(value: string, index: number): boolean {
  if (index === 0 || !isWordCode(value.charCodeAt(index - 1))) return true;
  return ESCAPED_SPACE_END.test(value.slice(Math.max(0, index - 6), index));
}

const SECRET_KEY_NAMES =
  'authorization|api[_-]?key|token|password|passphrase|secret|access[_-]?token|refresh[_-]?token|client[_-]?secret';

/**
 * Credential header families by suffix (`X-GitHub-Token`, `X-Amz-Security-Token`, `X-Api-Key`,
 * `X-Hub-Signature-256`…): a bounded name ending in a credential word after `-` or `_`, optionally
 * followed by a numeric version.
 */
const CREDENTIAL_HEADER_FAMILY = String.raw`[a-z0-9][\w-]{0,60}?[-_](?:token|api-?key|auth|authorization|secret|signature|password|passphrase|credentials?|session-?id)(?:-\d{1,4})?`;

/** Quoted (JSON) keys also cover credential headers serialized from header objects. */
const QUOTED_SECRET_KEY_NAMES = `${CREDENTIAL_HEADER_FAMILY}|${SECRET_KEY_NAMES}|proxy[_-]authorization|cookie|set[_-]cookie|x[_-]api[_-]key|x[_-]auth[_-]token|x[_-]emdash[_-]token|private[_-]token|x[_-]amz[_-]security[_-]token|x[_-]goog[_-]api[_-]key`;

/** Headers whose whole value is a credential, whatever scheme or format it uses. */
const CREDENTIAL_HEADER_NAMES = '(?:proxy-)?authorization|(?:set-)?cookie';

/**
 * Structured field names that hold a credential, matched against the whole normalized name
 * (`dbPassword` → `db-password`, a dotted key by its last segment), never as a substring, so
 * `tokenCount`, `sessionId`, `hasToken`, `sshAuth` and `methodSignature` stay readable.
 */
const CREDENTIAL_FIELD = new RegExp(
  '^(?:auth|credentials?|signature|x-(?:[a-z0-9-]+-)?signature|' +
    '(?!(?:has|page|next-page|cancellation)-)(?:[a-z0-9-]*-)?' +
    '(?:token|pass-?word|pass-?phrase|secret|x?api-?key|(?:private|secret|access|signing)-?key|' +
    '(?:proxy-)?authorization|(?:set-)?cookie|jwt|bearer))(?:-?\\d{1,4})?$'
);

/** Bare names whose object value is walked rather than replaced, as in `{ auth: { type } }`. */
const CREDENTIAL_CONTAINER = /^(?:auth|credentials?)$/;

/** `false`, `'credential'`, or `'container'` for a bare `auth` whose object value is walked. */
export function credentialField(name: string): false | 'credential' | 'container' {
  const normalized = name
    .slice(name.lastIndexOf('.') + 1)
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-/, '')
    .toLowerCase();
  if (!CREDENTIAL_FIELD.test(normalized)) return false;
  return CREDENTIAL_CONTAINER.test(normalized) ? 'container' : 'credential';
}

/** A space or tab, raw or as any JSON escape. */
const ESCAPED_BLANK = String.raw`\\+(?:t|u00(?:09|20))`;
const INDENT = String.raw`(?:[ \t]|${ESCAPED_BLANK})`;

/**
 * Header position, for the suffix families: the start of a line (raw or serialized, optionally
 * indented or after a one-word prefix such as Git's `remote:`), or just after a quote. Prose such as
 * "we use the refresh-token: flow" mid-sentence is not in header position.
 *
 * The rule checks a word boundary and a bounded header name before this lookbehind, so the
 * lookbehind runs only where such a header starts; its indentation is bounded too. Run at every
 * position with an unbounded `[ \t]+`, it rescanned a whole run of blanks from each position.
 */
const HEADER_POSITION = String.raw`${WORD_START}(?=(?:${CREDENTIAL_HEADER_FAMILY})[ \t]*:)(?<=(?:^|[\r\n\v\f"']|\\+[nrf]|\\u000[a-dA-D])(?:${INDENT}{1,64}|[^\s\\"'=]{1,40}${INDENT}{1,64})?)`;

/**
 * A double-quoted segment, opened by a quote with `group` capturing the backslashes before it (none
 * in raw text, one once serialized, three twice serialized). At that escape level each raw
 * backslash is written as `\k<group>\\`, so a raw run of b backslashes before a quote appears as
 * b·(k + 1) + k backslashes. The quote is escaped when b is odd (`username="a\"b"`) and closes the
 * segment when b is even; both cases are consumed exactly, as are other escapes. A line break,
 * raw or serialized, is never consumed. Every alternative starts differently or fails within one
 * backslash run, so matching stays linear.
 */
function quotedSegment(group: string, stopChars = '', openGuard = ''): string {
  const slash = String.raw`\k<${group}>\\`;
  const content = unrolled(
    String.raw`[^"\\\r\n${stopChars}]`,
    String.raw`\\+[^\\"nr\r\n${stopChars}]|(?:${slash}${slash})*${slash}\k<${group}>"|(?:${slash}${slash})+(?=\k<${group}>")`
  );
  return String.raw`(?<${group}>\\*)"${openGuard}${content}\k<${group}>"`;
}

/**
 * What can follow a quote that closes a JSON string, at any serialization level: `}`, `]`, `:`, the
 * end of input, or a comma and then another JSON value; whitespace may come first, raw or serialized.
 * This is the whole JSON grammar after a string, so a quote not followed by it is never a JSON
 * string end, while a Digest list's `", response=…` is not mistaken for one.
 */
const JSON_STRING_END = String.raw`(?:\s|\\+[nrt])*(?:,(?:\s|\\+[nrt])*(?:\\*"|[-\d{[]|true\b|false\b|null\b)|[}\]:]|$)`;

/**
 * The value of a credential header, up to the end of its line. Redaction runs on raw text and on
 * JSON-serialized log lines (where a line break is `\n`, or `\\n` one level deeper), so the value
 * stops at a raw line break and at any backslash run followed by `n` or `r`. It also stops at the
 * unescaped `"` that closes a JSON string; a quoted segment inside the value, such as Digest's
 * `username="alice"` (or `\"alice\"` once serialized), is consumed whole when it closes at the same
 * escape level it opened at. An opening quote followed by `,` `}` `]` `:` or the end of input is
 * the end of a JSON string, not a segment, so a serialized line stays valid JSON.
 *
 * Every token begins with a distinct character class, so matching stays linear. `group` names the
 * quote-level capture, which must be unique within one pattern.
 */
function credentialHeaderValue(stopChars = '', group = 'q'): string {
  const segment = quotedSegment(group, stopChars, `(?!${JSON_STRING_END})`);
  // A quote that opens no complete segment, such as the unbalanced quote in `"Basic abc`, is part
  // of the value; one that may end a JSON string, or that is followed by a blank or line break
  // (a closing quote around the header), is not.
  const loneQuote = String.raw`\\*"(?!${JSON_STRING_END}|\s|\\+[nrt])`;
  return String.raw`(?:[^\r\n\\"${stopChars}]+|\\+[^\\"nr\r\n${stopChars}]|${segment}|${loneQuote})+`;
}

/** A line break, raw or as serialized by JSON.stringify at any depth. */
const LINE_BREAK = String.raw`(?:\r?\n|(?:\\+r)?\\+n)`;

/** A space or tab, raw or serialized. */
const BLANK = String.raw`(?:[ \t]|\\+t)`;

/** Runs of blanks, unrolled (see `unrolled`). */
const BLANKS = unrolledPlus(String.raw`[ \t]`, String.raw`\\+t`);
const OPTIONAL_BLANKS = unrolled(String.raw`[ \t]`, String.raw`\\+t`);

/** One auth parameter: `name=token` or `name="quoted"`, at any escape level. */
function authParam(group: string): string {
  return String.raw`[\w-]+[ \t]*=[ \t]*(?:${quotedSegment(group)}|[^\s,"\\]+)`;
}

/**
 * The start of a folded (obs-fold) continuation line: a line break, an optional one-word line prefix
 * such as Git's `remote:` or curl's `>`, then indentation.
 */
const CONTINUATION_LEAD = String.raw`${LINE_BREAK}(?:[^\s\\"'=]{1,40}${BLANK})?${BLANKS}`;

/**
 * Between auth parameters: blanks with an optional comma, or a comma with optional blanks. Each
 * alternative starts with a different character and every blank run is followed by a comma or by
 * the end of the separator, so no two blank runs can split the same characters. The earlier
 * `blanks*,?blanks*` could, which made a long blank run that fails at the end quadratic.
 */
const PARAM_SEPARATOR = String.raw`(?:${BLANKS}(?:,${OPTIONAL_BLANKS})?|,${OPTIONAL_BLANKS})`;

/**
 * A continuation line made only of auth parameters (`response="…", nonce=…`), separated by commas
 * or whitespace and followed by the end of the line or of the enclosing JSON string. RFC 9112
 * forbids senders to generate obs-fold, but remote command output is attacker-controlled, so these
 * lines are redacted too; a stack frame, YAML, or prose line is not a parameter list and survives.
 * The separators make each split unambiguous, so matching stays linear.
 */
const AUTH_PARAM_LINE = String.raw`${authParam('p1')}(?:${PARAM_SEPARATOR}${authParam('p2')})*${PARAM_SEPARATOR}?(?=[\r\n]|\\+[nr]|\\*"(?:[,}\]:]|$)|$)`;

const AUTH_PARAM_CONTINUATION = new RegExp(
  String.raw`(${CONTINUATION_LEAD})${AUTH_PARAM_LINE}`,
  'g'
);

/**
 * A credential header pattern: the name, the separator, the whole value, and any auth-parameter
 * continuation lines, each of which is redacted while its line break and indentation are kept.
 */
function credentialHeader(position: string, names: string, stopChars = ''): Redaction {
  return [
    new RegExp(
      String.raw`${position}${WORD_START}(${names})([ \t]*:[ \t]*)${credentialHeaderValue(stopChars)}(?<continuation>(?:${CONTINUATION_LEAD}${AUTH_PARAM_LINE})*)`,
      'gi'
    ),
    (...args: unknown[]) => {
      const [, name, separator] = args as string[];
      const { continuation } = args[args.length - 1] as { continuation: string };
      const lines = continuation.replace(AUTH_PARAM_CONTINUATION, '$1[REDACTED]');
      return `${name}${separator}[REDACTED]${lines}`;
    },
  ];
}

/** A key/value value: one token, stopping at whitespace, delimiters, or a serialized line break. */
const SECRET_VALUE = unrolledPlus(String.raw`[^\s,"'}\\]`, String.raw`\\+[^\\\s,"'}nr]`);

const PEM_BEGIN = '-----BEGIN';
const PEM_END = '-----END';
const PEM_DASHES = '-----';
const PEM_LABEL_MAX_LENGTH = 40;

/** The index after `<label>-----` at `start`, for a 1–40 character label without `-` or a newline. */
function pemLabelEnd(value: string, start: number): number {
  for (let index = start; index < value.length && index - start <= PEM_LABEL_MAX_LENGTH; index++) {
    const char = value[index];
    if (char === '\n') return -1;
    if (char !== '-') continue;
    return index > start && value.startsWith(PEM_DASHES, index) ? index + PEM_DASHES.length : -1;
  }
  return -1;
}

/**
 * The end of the first `-----END <label>-----` line starting at or after `from`, or -1. A candidate
 * without a valid label is skipped, so dash runs inside the block (a PGP `Comment:` line, a dashed
 * divider) do not end the search.
 */
function pemEndLineEnd(value: string, from: number): number {
  for (let at = value.indexOf(PEM_END, from); at !== -1; at = value.indexOf(PEM_END, at + 1)) {
    const end = pemLabelEnd(value, at + PEM_END.length);
    if (end !== -1) return end;
  }
  return -1;
}

/**
 * The end of the string a block with no END line sits in: the first quote after `from` with an even
 * run of backslashes before it (one that closes a JSON string at the top level, whatever escape
 * level the block is at), or the end of the text. Stopping there keeps a serialized line valid JSON.
 */
function enclosingStringEnd(value: string, from: number): number {
  let backslashes = 0;
  for (let index = from; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 34 && backslashes % 2 === 0) return index;
    backslashes = code === 92 ? backslashes + 1 : 0;
  }
  return value.length;
}

/**
 * Replaces each `-----BEGIN <label>-----` … `-----END <label>-----` block in one forward pass, with
 * the pairing of v1.2.13's `/-----BEGIN[^-\n]{1,40}-----[\s\S]+?-----END[^-\n]{1,40}-----/`: each
 * BEGIN line runs to the first END line after at least one character of body. That lazy regex
 * rescanned to the end of the input from every BEGIN line with no END after it, which is quadratic
 * on a line of repeated BEGIN headers; here, once no END line follows a position, none is looked
 * for again.
 *
 * A BEGIN line with no END line after it (a truncated key) is redacted to the end of its string,
 * where v1.2.13 wrote it in full.
 */
function redactPemBlocks(value: string): string {
  let redacted = '';
  let copiedUpTo = 0;
  let searchFrom = 0;
  let noEndLineFrom = value.length + 1;
  for (;;) {
    const begin = value.indexOf(PEM_BEGIN, searchFrom);
    if (begin === -1) break;
    const bodyStart = pemLabelEnd(value, begin + PEM_BEGIN.length);
    if (bodyStart === -1) {
      searchFrom = begin + PEM_BEGIN.length;
      continue;
    }
    let end = bodyStart + 1 < noEndLineFrom ? pemEndLineEnd(value, bodyStart + 1) : -1;
    if (end === -1) {
      noEndLineFrom = Math.min(noEndLineFrom, bodyStart + 1);
      end = enclosingStringEnd(value, bodyStart);
    }
    redacted += `${value.slice(copiedUpTo, begin)}[REDACTED_PEM_BLOCK]`;
    copiedUpTo = searchFrom = end;
  }
  return copiedUpTo === 0 ? value : redacted + value.slice(copiedUpTo);
}

/** A JSON string at the top level of a serialized line, or one or two serialization levels deeper. */
const JSON_LEVELS = [
  {
    literal: '"',
    quote: '"',
    string: String.raw`"${unrolled(String.raw`[^"\\\r\n]`, String.raw`\\.`)}"`,
  },
  {
    literal: '\\"',
    quote: String.raw`\\"`,
    string: String.raw`\\"${unrolled(String.raw`[^"\\\r\n]`, String.raw`\\\\(?:\\.|[^"\\])|\\[^"\\]`)}\\"`,
  },
  {
    literal: '\\\\\\"',
    quote: String.raw`\\\\\\"`,
    string: String.raw`\\\\\\"${unrolled(String.raw`[^"\\\r\n]`, String.raw`\\\\\\\\(?:\\\\\\.|[^"\\])|\\\\?[^"\\]`)}\\\\\\"`,
  },
];

/** A JSON string at any of `JSON_LEVELS`. */
const JSON_STRING = JSON_LEVELS.map(({ string }) => string).join('|');

/** JSON whitespace, raw or serialized. */
const JSON_SPACE = unrolled(String.raw`[ \t\r\n]`, String.raw`\\+[nrt]`);

/**
 * Credential headers in JSON shapes other than `"name":"value"`: an array of values
 * (`"authorization":["Digest …"]`) and a HAR-style name/value pair
 * (`{"name":"Authorization","value":"Digest …"}`, in either key order). Each value string is
 * replaced; the structure and whitespace stay. Every pattern starts at a key and scans forward
 * once, so matching stays linear.
 */
function jsonCredentialShapes(): Redaction[] {
  const w = JSON_SPACE;
  const headerNames = `${CREDENTIAL_HEADER_NAMES}|${CREDENTIAL_HEADER_FAMILY}`;
  return JSON_LEVELS.flatMap(({ literal, quote: q, string }): Redaction[] => {
    const redacted = `${literal}[REDACTED]${literal}`;
    const element = new RegExp(string, 'g');
    return [
      [
        new RegExp(
          String.raw`(${q}(?:${QUOTED_SECRET_KEY_NAMES})${q}${w}:${w})(\[${w}${string}(?:${w},${w}${string})*${w}\])`,
          'gi'
        ),
        (_match: string, key: string, values: string) => key + values.replace(element, redacted),
      ],
      [
        new RegExp(
          String.raw`(${q}name${q}${w}:${w}${q}(?:${headerNames})${q}${w},${w}${q}value${q}${w}:${w})${string}`,
          'gi'
        ),
        `$1${redacted}`,
      ],
      [
        new RegExp(
          String.raw`(${q}value${q}${w}:${w})${string}(${w},${w}${q}name${q}${w}:${w}${q}(?:${headerNames})${q})`,
          'gi'
        ),
        `$1${redacted}$2`,
      ],
    ];
  });
}

/**
 * JSON whitespace after a quoted key's colon, where a line break may also be followed by a one-word
 * line prefix: pretty-printed JSON echoed by a remote server reaches the log as Git `remote:` (or
 * curl `>`/`<`) lines, so the value sits on a prefixed line. The prefix is bounded, contains no
 * blank, quote, backslash, or `=`, and only counts right after a line break, so matching stays
 * linear; it applies only before a quoted value.
 */
const PREFIXED_JSON_SPACE = unrolled(
  String.raw`[ \t\r\n]`,
  String.raw`\\+[nrt]|(?<=\n|\\n)[^\s\\"'=]{1,40}(?=[ \t])`
);

/** `[REDACTED]` in the same quotes as `value`: `"…"`, `\"…\"`, `\\\"…\\\"`, or `'…'`. */
function quotedRedaction(value: string): string {
  const quote = value.slice(0, value.search(/["']/) + 1);
  return `${quote}[REDACTED]${quote}`;
}

const isWordCode = (code: number): boolean =>
  (code >= 48 && code <= 57) ||
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95;
const isWordOrDashCode = (code: number): boolean => isWordCode(code) || code === 45;
const isAlnumOrDashCode = (code: number): boolean => isWordOrDashCode(code) && code !== 95;
const isAlnumCode = (code: number): boolean => isWordCode(code) && code !== 95;

/** Whether `index` is a word boundary (`\b`): word-ness changes across it. */
function isBoundary(value: string, index: number): boolean {
  const before = index > 0 && isWordCode(value.charCodeAt(index - 1));
  const after = index < value.length && isWordCode(value.charCodeAt(index));
  return before !== after;
}

/** The end of the maximal run of `body` characters starting at `from`. */
function runEnd(value: string, from: number, body: (code: number) => boolean): number {
  let index = from;
  while (index < value.length && body(value.charCodeAt(index))) index++;
  return index;
}

/**
 * Where a greedy `body{min,}\b` starting at `from` ends: the last word boundary in the body run at
 * least `min` characters in, or -1.
 */
function greedyBodyEnd(value: string, from: number, body: (code: number) => boolean, min: number) {
  const max = runEnd(value, from, body);
  for (let end = max; end >= from + min; end--) if (isBoundary(value, end)) return { end, max };
  return { end: -1, max };
}

type TokenMatch = { start: number; end: number; resume: number };

/**
 * Replaces tokens found by `find`, scanning forward with loops rather than regex backtracking: a
 * backtracking regex over a multi-megabyte token can exhaust the stack and throw, and logging must
 * never throw. `find(value, from)` returns the next match at or after `from`, or null.
 */
function replaceTokens(
  value: string,
  label: string,
  find: (value: string, from: number) => TokenMatch | null
): string {
  let redacted = '';
  let copiedUpTo = 0;
  let from = 0;
  for (let match = find(value, from); match; match = find(value, from)) {
    redacted += `${value.slice(copiedUpTo, match.start)}[${label}]`;
    copiedUpTo = match.end;
    from = match.resume;
  }
  return copiedUpTo === 0 ? value : redacted + value.slice(copiedUpTo);
}

/**
 * A vendor token: one of `prefixes`, starting where `\b` would (the previous character is not a
 * word character), then a greedy body of `body` characters ending at a word boundary at least `min`
 * characters in: the same matches as `\bPREFIX[body]{min,}\b`. When a body fails, every later prefix
 * in the same body run has a subset of its end positions and fails too, so the scan skips that run;
 * each character is visited a bounded number of times.
 */
function prefixedToken(
  prefixes: RegExp,
  body: (code: number) => boolean,
  min: number,
  label: string
): Redaction {
  const find = (value: string, from: number): TokenMatch | null => {
    const candidates = new RegExp(prefixes.source, 'g');
    candidates.lastIndex = from;
    for (let found = candidates.exec(value); found; found = candidates.exec(value)) {
      const start = found.index;
      if (!isKeyStart(value, start)) continue;
      const bodyStart = start + found[0].length;
      const { end, max } = greedyBodyEnd(value, bodyStart, body, min);
      if (end !== -1) return { start, end, resume: end };
      candidates.lastIndex = Math.max(max, start + 1);
    }
    return null;
  };
  return (value) => replaceTokens(value, label, find);
}

/**
 * A JWT, as `\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}\b`: the first two segments run to the end of
 * their `[\w-]` runs (the only place a `.` can follow), the third ends at a word boundary. If the
 * first `eyJ` of a run fails, every later one in that run shares its tail and fails too.
 */
function redactJwts(value: string): string {
  const segmentEnd = (from: number, min: number): number => {
    const end = runEnd(value, from, isWordOrDashCode);
    return end - from >= min && value.charCodeAt(end) === 46 ? end : -1;
  };
  const find = (input: string, from: number): TokenMatch | null => {
    for (let start = input.indexOf('eyJ', from); start !== -1; start = input.indexOf('eyJ', from)) {
      from = start + 1;
      if (!isKeyStart(input, start)) continue;
      const runStop = runEnd(input, start, isWordOrDashCode);
      const first = segmentEnd(start + 3, 8);
      const second =
        first !== -1 && input.startsWith('eyJ', first + 1) ? segmentEnd(first + 4, 8) : -1;
      const third = second !== -1 ? greedyBodyEnd(input, second + 1, isWordOrDashCode, 8).end : -1;
      if (third !== -1) return { start, end: third, resume: third };
      from = Math.max(from, runStop);
    }
    return null;
  };
  return replaceTokens(value, 'REDACTED_JWT', find);
}

/** The length of a serialized escape at `index` (a backslash run, then `letter`), or 0. */
function escapeLength(value: string, index: number, letter: number): number {
  let end = index;
  while (value.charCodeAt(end) === 92) end++;
  return end > index && value.charCodeAt(end) === letter ? end + 1 - index : 0;
}

/**
 * A raw or serialized line break at `index`, as its length, or 0. A run of carriage returns
 * followed by a line feed is one break, as terminal output writes a line ending (`\r\r\n`); a `\r`
 * not followed that way is a break on its own, as is a lone `\n`. Raw and serialized forms are
 * read alike, with loops, so a long run is scanned once per call.
 */
function lineBreakLength(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code === 10) return 1;
  if (code === 13) {
    let end = index + 1;
    while (value.charCodeAt(end) === 13) end++;
    return value.charCodeAt(end) === 10 ? end + 1 - index : 1;
  }
  const newline = escapeLength(value, index, 110);
  if (newline > 0) return newline;
  const first = escapeLength(value, index, 114);
  if (first === 0) return 0;
  let end = index;
  for (let next = first; next > 0; next = escapeLength(value, end, 114)) end += next;
  const lineFeed = escapeLength(value, end, 110);
  return lineFeed > 0 ? end + lineFeed - index : first;
}

/** The start of the line containing `index`: just after the previous raw or serialized break. */
function lineStart(value: string, index: number): number {
  for (let at = index - 1; at >= 0; at--) {
    const code = value.charCodeAt(at);
    if (code === 10 || code === 13) return at + 1;
    if ((code === 110 || code === 114) && value.charCodeAt(at - 1) === 92) return at + 1;
  }
  return 0;
}

const NEXT_LINE_KEY = new RegExp(
  String.raw`${WORD_START}(${SECRET_KEY_NAMES}|${CREDENTIAL_HEADER_NAMES}|${CREDENTIAL_HEADER_FAMILY})\b(?:[ \t]*([:=]))?[ \t]*(?:(?:basic|bearer|token|digest|negotiate|ntlm)[ \t]*)?(?=\r|\n|\\+[nr])`,
  'gi'
);
const HEADER_KEY = new RegExp(
  String.raw`^(?:${CREDENTIAL_HEADER_NAMES}|${CREDENTIAL_HEADER_FAMILY})$`,
  'i'
);

/** Whether the text scan treats `name` as a credential header, for `{ name, value }` pairs. */
export function credentialHeaderName(name: string): boolean {
  return HEADER_KEY.test(name);
}

/** Longest shared line prefix considered, so comparing two lines stays bounded. */
const MAX_LINE_PREFIX = 64;
const SEPARATOR_AT = /[ \t]*[:=][ \t]*/y;
const KEY_LIKE_AT = /[\w.-]+[ \t]*[:=](?:[ \t]|$|\r|\n|\\+[nr])/y;
const HEADER_VALUE_AT = new RegExp(credentialHeaderValue(), 'y');
const SCALAR_AT = new RegExp(
  String.raw`(?:(?:basic|bearer|token)[ \t]+)?(?:${JSON_LEVELS[0].string}|${JSON_LEVELS[1].string}|'[^'\\\r\n]*'|${SECRET_VALUE})`,
  'iy'
);
/** After a value that stood alone on its line: optional closing delimiters, then the line's end. */
const LONE_VALUE_END_AT = new RegExp(
  String.raw`[ \t]*(?:[,}\]]+[ \t]*)?(?:(?<=[ \t])#[^\r\n\\"]*)?(?=\r|\n|\\+[nr]|\\*"(?:${JSON_STRING_END})|$)`,
  'y'
);

/** A blank at `index` (space, tab, or a serialized tab): its length, or 0. */
function blankLength(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code === 32 || code === 9) return 1;
  let end = index;
  while (value.charCodeAt(end) === 92) end++;
  return end > index && value.charCodeAt(end) === 116 ? end + 1 - index : 0;
}

/** The blanks at `index`: their length and their width, counting a tab as 8 columns. */
function blanksAt(value: string, index: number): { length: number; width: number } {
  let length = 0;
  let width = 0;
  for (
    let blank = blankLength(value, index);
    blank > 0;
    blank = blankLength(value, index + length)
  ) {
    width += blank === 1 && value.charCodeAt(index + length) === 32 ? 1 : 8;
    length += blank;
  }
  return { length, width };
}

/**
 * The length of the line prefix the key line (`keyText`, the text before the key) shares with the
 * line at `at`: the longest common start, at most `MAX_LINE_PREFIX` characters, that ends after a
 * word and is followed by a blank in both lines (`remote:`, `npm ERR!`, `debug1:`), or 0.
 */
function sharedLinePrefix(keyText: string, value: string, at: number): number {
  if (keyText.length === 0 || blankLength(keyText, 0) > 0) return 0;
  const limit = Math.min(keyText.length, MAX_LINE_PREFIX);
  let common = 0;
  while (common < limit && keyText.charCodeAt(common) === value.charCodeAt(at + common)) common++;
  for (let end = common; end > 0; end--) {
    if (blankLength(keyText, end) === 0 || blankLength(value, at + end) === 0) continue;
    if (blankLength(keyText, end - 1) === 0) return end;
  }
  return 0;
}

/**
 * A whole line that is a JavaScript (V8) stack frame: `at name (file:line:col)`, `at file:line:col`,
 * `at async name (…)`, `at new Name (…)`, or a `native`, `<anonymous>`, or `index N` location. An
 * error message ending in a key-like word (`Error: token:`) is followed by its stack, which must
 * stay readable; any other line starting with "at" is still a value.
 */
const STACK_FRAME_LOCATION = String.raw`(?:[^\s()]+:\d+:\d+|native|<anonymous>|index \d+)`;
const STACK_FRAME_AT = new RegExp(
  String.raw`at (?:async )?(?:new )?(?:[^\s()]+(?: \[as [^\]\s]+\])? \((?:${unrolledPlus(String.raw`[^()\r\n\\]`, String.raw`\\(?![\\nr])`)}:\d+:\d+|native|<anonymous>|index \d+)\)|${STACK_FRAME_LOCATION})[ \t]*(?=\r|\n|\\+[nr]|\\*"(?:${JSON_STRING_END})|$)`,
  'y'
);

function matchAt(pattern: RegExp, value: string, index: number): string | null {
  pattern.lastIndex = index;
  const match = pattern.exec(value);
  return match ? match[0] : null;
}

/**
 * A sensitive key or credential header with no value on its own line (`password:`, then the value
 * on the next line, or only a scheme word such as `Bearer` before the break), as YAML-like dumps
 * and wrapped command output produce. The immediately following line may repeat the key line's
 * prefix (Git's `remote:`, `npm ERR!`), which is skipped. After it, if the line is indented, one
 * quoted or unquoted scalar there is redacted, or a credential header's whole value; if it is not
 * indented, it counts only when that one scalar is all it holds, so prose after a key such as
 * "Missing token:" is kept. The separator may also start the next line. A line that is itself a
 * key (`username: x`), a stack frame, or not immediately next is never consumed. Each candidate looks at its own
 * two lines only.
 */
function redactNextLineValues(value: string, keys = NEXT_LINE_KEY): string {
  let redacted = '';
  let copiedUpTo = 0;
  keys.lastIndex = 0;
  for (let match = keys.exec(value); match; match = keys.exec(value)) {
    const header = HEADER_KEY.test(match[1]);
    let separated = match[2] !== undefined;
    let at = match.index + match[0].length;
    // The key line's text starts after any quote opening a JSON string on that line.
    const keyLine = value.slice(lineStart(value, match.index), match.index);
    const keyText = keyLine.slice(keyLine.lastIndexOf('"') + 1);
    let free = false;
    for (let breaks = 0; breaks < 2; breaks++) {
      const lineBreak = lineBreakLength(value, at);
      if (lineBreak === 0) break;
      at += lineBreak;
      // A line prefix both lines share (`remote:`, `npm ERR!`) is skipped, not trusted. After it,
      // the line counts as indented only if its blanks are wider than the key line's there;
      // otherwise it must hold only the value.
      const prefix = sharedLinePrefix(keyText, value, at);
      const indent = blanksAt(value, at + prefix);
      free ||= indent.width > blanksAt(keyText, prefix).width;
      at += prefix + indent.length;
      if (separated) break;
      const separator = matchAt(SEPARATOR_AT, value, at);
      if (separator === null) break;
      at += separator.length;
      separated = true;
      if (lineBreakLength(value, at) === 0) break;
    }
    if (
      !separated ||
      lineBreakLength(value, at) > 0 ||
      matchAt(KEY_LIKE_AT, value, at) !== null ||
      matchAt(STACK_FRAME_AT, value, at) !== null
    ) {
      continue;
    }
    // An indented line gives its whole value (a quoted value keeps its quotes); an unindented
    // line gives one scalar that must be all the line holds, apart from a `# comment`.
    const quotedScalar = header ? null : matchAt(SCALAR_AT, value, at);
    const quoted = quotedScalar !== null && /^(?:\\*"|')/.test(quotedScalar);
    const scalar =
      free && !quoted
        ? matchAt(HEADER_VALUE_AT, value, at)
        : (quotedScalar ?? matchAt(SCALAR_AT, value, at));
    if (!scalar) continue;
    if (!free && matchAt(LONE_VALUE_END_AT, value, at + scalar.length) === null) continue;
    const replacement = quoted ? quotedRedaction(scalar) : '[REDACTED]';
    redacted += `${value.slice(copiedUpTo, at)}${replacement}`;
    copiedUpTo = at + scalar.length;
    keys.lastIndex = copiedUpTo;
  }
  return copiedUpTo === 0 ? value : redacted + value.slice(copiedUpTo);
}

/** Encoded spaces (`%20` or `+`), unrolled like the loops above. */
const PERCENT_SPACES = String.raw`\+*(?:%20\+*)*`;

const SECRET_PATTERNS: Redaction[] = [
  // Any scheme://user:pass@ — covers postgres, mongodb, redis, mysql, amqp, https…
  // Runs first so a credential URL keeps its host instead of matching as `token:value`.
  // The scheme is bounded so a long dotted or dashed run is not rescanned from every position; a
  // longer run keeps its leading characters and still has its credentials redacted.
  [/([a-z0-9+.-]{1,32}:\/\/)[^\s:/?#@]*:[^\s@/?#]+@/gi, '$1[REDACTED_CREDENTIALS]@'],
  // JSON-quoted key/value: "key":"value" or \"key\":\"value\", with escapes inside the value and
  // raw or serialized whitespace, line breaks included, around the colon (pretty-printed JSON), and
  // a line prefix such as `remote:` before a value on the next line. The value's quoting level is
  // matched independently of the key's, as main did.
  [
    new RegExp(
      String.raw`(\\\\\\"|\\?")(${QUOTED_SECRET_KEY_NAMES})\1(${JSON_SPACE}:${PREFIXED_JSON_SPACE})(${JSON_STRING})`,
      'gi'
    ),
    (_match: string, quote: string, keyName: string, separator: string, value: string) =>
      `${quote}${keyName}${quote}${separator}${quotedRedaction(value)}`,
  ],
  // A sensitive key or credential header whose value starts on the next line. It runs before the
  // same-line rules, which would otherwise take a lone scheme word (`Authorization: Bearer`) as the
  // whole value.
  redactNextLineValues,
  // Credential headers as arrays of values or HAR-style name/value pairs.
  ...jsonCredentialShapes(),
  // Credential headers: the whole value is redacted, whatever the scheme (Basic, Bearer, Digest,
  // Negotiate, NTLM, AWS4-HMAC-SHA256, a quoted value…). Inside a single-quoted string, such as a
  // logged `curl -H 'Authorization: …' url`, the value also ends at the closing quote.
  credentialHeader("(?<=')", CREDENTIAL_HEADER_NAMES, "'"),
  credentialHeader("(?<!')", CREDENTIAL_HEADER_NAMES),
  // Credential header families by suffix, in header position: the whole value, like Authorization.
  credentialHeader(HEADER_POSITION, CREDENTIAL_HEADER_FAMILY),
  // An unquoted key with a quoted value (`password: "…"`, `token=\n  '…'`): the quotes bound the
  // value, so it may follow a line break without swallowing the next line's text.
  [
    new RegExp(
      String.raw`${WORD_START}(${SECRET_KEY_NAMES})(${JSON_SPACE}[:=]${JSON_SPACE})(${JSON_STRING}|'[^'\\\r\n]*')`,
      'gi'
    ),
    (_match: string, keyName: string, separator: string, value: string) =>
      `${keyName}${separator}${quotedRedaction(value)}`,
  ],
  // Unquoted key=value or key: value. An auth scheme word before the value is skipped so the
  // credential itself is redacted; nothing here crosses a line break.
  [
    new RegExp(
      String.raw`${WORD_START}(${SECRET_KEY_NAMES})(${unrolled('[ \\t]', ESCAPED_BLANK)}[:=]${unrolled('[ \\t]', ESCAPED_BLANK)})(?:(?:basic|bearer|token)${unrolledPlus('[ \\t]', ESCAPED_BLANK)})?${SECRET_VALUE}`,
      'gi'
    ),
    '$1$2[REDACTED]',
  ],
  // Percent-encoded forms, as in a logged URL: `Authorization%3A%20Digest%20…` and
  // `access_token%3D…`, where a name may also follow an escape such as `%3F` or `%26`. They fire
  // only after a secret name and an encoded `:` or `=`, so ordinary encoded URLs are left alone.
  // A header value runs to an encoded or raw `&`, line break, quote, or whitespace; a key/value
  // value also stops at an encoded space, comma, or quote.
  [
    new RegExp(
      String.raw`(?:${WORD_START}|(?<=%[0-9A-F]{2}))(${CREDENTIAL_HEADER_NAMES}|${CREDENTIAL_HEADER_FAMILY})(%3A${PERCENT_SPACES})${unrolledPlus(String.raw`[^\s&#"'\\%]`, '%(?!26|0A|0D)[0-9A-F]{2}')}`,
      'gi'
    ),
    '$1$2[REDACTED]',
  ],
  [
    new RegExp(
      String.raw`(?:${WORD_START}|(?<=%[0-9A-F]{2}))(${SECRET_KEY_NAMES})(%3[AD]${PERCENT_SPACES})(?:(?:basic|bearer|token)(?=%20|\+)${PERCENT_SPACES})?${unrolledPlus(String.raw`[^\s&#"'\\%+,]`, '%(?!26|0A|0D|20|2C|22|27)[0-9A-F]{2}')}`,
      'gi'
    ),
    '$1$2[REDACTED]',
  ],
  // PEM blocks (private keys)
  redactPemBlocks,
  // Known token prefixes — order matters: vendor-specific before generic.
  [
    new RegExp(String.raw`${WORD_START}gh[oprsu]_[A-Za-z0-9]{36,255}\b`, 'g'),
    '[REDACTED_GITHUB_TOKEN]',
  ],
  [
    new RegExp(String.raw`${WORD_START}github_pat_[A-Za-z0-9_]{22,255}\b`, 'g'),
    '[REDACTED_GITHUB_TOKEN]',
  ],
  prefixedToken(/glpat-/, isWordOrDashCode, 20, 'REDACTED_GITLAB_TOKEN'),
  prefixedToken(/npm_/, isAlnumCode, 36, 'REDACTED_NPM_TOKEN'),
  [new RegExp(String.raw`${WORD_START}AKIA[0-9A-Z]{16}\b`, 'g'), '[REDACTED_AWS_KEY]'],
  prefixedToken(/[spr]k_(?:live|test)_/, isAlnumCode, 20, 'REDACTED_STRIPE_KEY'),
  prefixedToken(/sk-ant-/, isWordOrDashCode, 20, 'REDACTED_ANTHROPIC_KEY'),
  prefixedToken(/sk-/, isWordOrDashCode, 20, 'REDACTED_OPENAI_KEY'),
  prefixedToken(/xox[baprs]-/, isAlnumOrDashCode, 20, 'REDACTED_SLACK_TOKEN'),
  redactJwts,
];

/** The secret patterns with keys and tokens also starting after an escape of whitespace. */
const NEXT_LINE_KEY_AFTER_ESCAPE = afterEscapedSpace(NEXT_LINE_KEY);
const SECRET_PATTERNS_AFTER_ESCAPE: Redaction[] = SECRET_PATTERNS.map((redaction) =>
  redaction === redactNextLineValues
    ? (value: string) => redactNextLineValues(value, NEXT_LINE_KEY_AFTER_ESCAPE)
    : typeof redaction === 'function'
      ? redaction
      : [afterEscapedSpace(redaction[0]), redaction[1]]
);
const NAME_AFTER_ESCAPE = new RegExp(
  String.raw`${ESCAPED_SPACE}(?:${SECRET_KEY_NAMES}|${CREDENTIAL_HEADER_NAMES}|${CREDENTIAL_HEADER_FAMILY}|gh[oprsu]_|github_pat_|AKIA)`,
  'i'
);
const secretPatterns = (value: string): Redaction[] =>
  NAME_AFTER_ESCAPE.test(value) ? SECRET_PATTERNS_AFTER_ESCAPE : SECRET_PATTERNS;

/** `runEnd`, under a name the IP scanners can use where `runEnd` is a parameter. */
const runEndOf = runEnd;
const isDigitCode = (code: number): boolean => code >= 48 && code <= 57;
const isHexCode = (code: number): boolean =>
  isDigitCode(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
const COLON = 58;
const DOT = 46;
/** Characters an IP address (v6 with an embedded v4 tail, or v4) is written with. */
const isIpRunCode = (code: number): boolean => isHexCode(code) || code === COLON || code === DOT;
const isDottedRunCode = (code: number): boolean => isDigitCode(code) || code === DOT;
/** RFC 6874 zone identifier characters (unreserved), which also covers the `%25` URI form. */
const isZoneCode = (code: number): boolean =>
  isWordCode(code) || code === 45 || code === DOT || code === 126;
/** The longest IPv6 text form, `ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255`. */
const IPV6_MAX_LENGTH = 45;
const IPV4_MAX_LENGTH = 15;

function isDottedQuad(text: string): boolean {
  const parts = text.split('.');
  return (
    parts.length === 4 && parts.every((part) => /^[0-9]{1,3}$/.test(part) && Number(part) <= 255)
  );
}

/** Whether `text` (at most IPV6_MAX_LENGTH characters) is an IPv6 address in RFC 4291 text form. */
function isIpv6Text(text: string): boolean {
  if (text.includes(':::')) return false;
  const halves = text.split('::');
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => (half === '' ? [] : half.split(':')));
  let count = 0;
  for (const [index, group] of groups.entries()) {
    if (group.includes('.')) {
      // An embedded IPv4 address is only valid as the last two groups.
      if (index !== groups.length - 1 || text.endsWith(':') || !isDottedQuad(group)) return false;
      count += 2;
    } else if (/^[0-9A-Fa-f]{1,4}$/.test(group)) {
      count++;
    } else {
      return false;
    }
  }
  return halves.length === 2 ? count <= 7 : count === 8;
}

const BACKSLASH = 92;

/**
 * Whether an address may start at `index`: the previous character is not a word character, or is
 * the letter of an escape (`\n`, `\t`, `\r`) in JSON-serialized text, which starts a line.
 */
function startsAfterBoundary(value: string, index: number): boolean {
  return isKeyStart(value, index);
}

/** Whether the text after `index` closes `quote`, allowing escaping backslashes before it. */
function closesQuote(value: string, index: number, quote: string): boolean {
  let at = index;
  while (value.charCodeAt(at) === BACKSLASH) at++;
  return value[at] === quote;
}

/**
 * The IPv6 address in the maximal address-character run [runStart, runEnd), with any zone and
 * enclosing brackets, or null.
 *
 * A run of hex groups and colons is ambiguous about where an address starts and ends
 * (`host:2001:db8::1`, Node's unbracketed `2001:db8::1:22`). The rule: the address must end the run,
 * optionally followed by a lone `:` or a `:port` of 1 to 5 digits, and must start the run or start
 * right after a single `:` separator inside it (a `key:` before it). Among every such reading that
 * is a valid address, the union is masked, so when readings disagree more is masked, never less: a
 * port or a hex key fragment may be masked, no part of an address is left. An address that does
 * not end its run, a run with two `::` (`a::b::c`), a time or a MAC address has no valid reading
 * and is left whole. Each run is judged once and only its last 45 + 6 characters are parsed.
 */
function ipv6InRun(value: string, runStart: number, runEnd: number): TokenMatch | null {
  let first = runStart;
  let last = runEnd;
  while (first < last && value.charCodeAt(first) === DOT) first++;
  while (last > first && value.charCodeAt(last - 1) === DOT) last--;
  if (last - first < 2) return null;
  // Where the address may end: the run's end, before a lone trailing `:`, or before `:port`.
  const ends = [last];
  if (value.charCodeAt(last - 1) === COLON) ends.push(last - 1);
  let portStart = last;
  while (
    portStart > first &&
    last - portStart < 5 &&
    isDigitCode(value.charCodeAt(portStart - 1))
  ) {
    portStart--;
  }
  if (portStart < last && portStart - 1 > first && value.charCodeAt(portStart - 1) === COLON) {
    ends.push(portStart - 1);
  }
  const escapedHexLetter =
    first > 0 &&
    value.charCodeAt(first - 1) === BACKSLASH &&
    (value[first] === 'b' || value[first] === 'f');
  const mayStart = (index: number): boolean =>
    (index === first && startsAfterBoundary(value, first)) ||
    (index === first + 1 && escapedHexLetter) ||
    (index > first &&
      value.charCodeAt(index - 1) === COLON &&
      !(index - 2 >= first && value.charCodeAt(index - 2) === COLON));
  let start = -1;
  let end = -1;
  for (const candidateEnd of ends) {
    for (
      let index = Math.max(first, candidateEnd - IPV6_MAX_LENGTH);
      index < candidateEnd - 1;
      index++
    ) {
      if (!mayStart(index) || !isIpv6Text(value.slice(index, candidateEnd))) continue;
      start = start < 0 ? index : Math.min(start, index);
      end = Math.max(end, candidateEnd);
      break;
    }
  }
  if (start < 0) return null;
  let matchEnd = end;
  if (end === runEnd && value.charCodeAt(end) === 37 /* % */) {
    let zoneEnd = runEndOf(value, end + 1, isZoneCode);
    // A full stop after the zone ends the sentence.
    while (zoneEnd > end + 1 && value.charCodeAt(zoneEnd - 1) === DOT) zoneEnd--;
    if (zoneEnd > end + 1) matchEnd = zoneEnd;
  }
  const followingIndex = matchEnd > end ? matchEnd : last < runEnd ? last : runEnd;
  if (followingIndex < value.length && isWordCode(value.charCodeAt(followingIndex))) {
    // A letter right after the run (`::before`, `2001:db8::1x`) makes it a word, not an address.
    if (matchEnd === end && last === runEnd) return null;
  }
  const before = start > 0 ? value[start - 1] : '';
  const bracketed = before === '[' && value[matchEnd] === ']';
  // A lone `::` is code (`x :: Int`) unless it stands as a value: bracketed or quoted.
  if (
    value.slice(start, end) === '::' &&
    !bracketed &&
    !((before === '"' || before === "'") && closesQuote(value, matchEnd, before))
  ) {
    return null;
  }
  return bracketed
    ? { start: start - 1, end: matchEnd + 1, resume: Math.max(matchEnd + 1, runEnd) }
    : { start, end: matchEnd, resume: Math.max(matchEnd, runEnd) };
}

/** A dotted-quad IPv4 address that is the whole of its digit-and-dot run, or null. */
function ipv4InRun(value: string, runStart: number, runEnd: number): TokenMatch | null {
  let start = runStart;
  let end = runEnd;
  while (start < end && value.charCodeAt(start) === DOT) start++;
  while (end > start && value.charCodeAt(end - 1) === DOT) end--;
  if (!startsAfterBoundary(value, start)) return null;
  if (end < value.length && isWordCode(value.charCodeAt(end))) return null;
  if (end - start > IPV4_MAX_LENGTH || !isDottedQuad(value.slice(start, end))) return null;
  return { start, end, resume: runEnd };
}

/** Finds the next address by scanning maximal runs of `isRunCode` and judging each once. */
function addressFinder(
  isRunCode: (code: number) => boolean,
  inRun: (value: string, runStart: number, runEnd: number) => TokenMatch | null
) {
  return (value: string, from: number): TokenMatch | null => {
    let index = from;
    while (index < value.length) {
      while (index < value.length && !isRunCode(value.charCodeAt(index))) index++;
      if (index >= value.length) return null;
      const end = runEndOf(value, index, isRunCode);
      const match = inRun(value, index, end);
      if (match) return match;
      index = end;
    }
    return null;
  };
}

/**
 * IPv6 then IPv4 addresses, every text form, as loops rather than regexes: each character is
 * visited a bounded number of times, so long runs of `:`, hex digits or dots stay linear, and an
 * invalid run is left whole rather than partly masked. IPv6 runs first so an IPv4-mapped address
 * (`::ffff:192.0.2.1`) is masked whole; MAC addresses are masked afterwards, so the MAC pattern can
 * no longer mask a fragment of an IPv6 address.
 */
function redactIpAddresses(value: string): string {
  const ipv6 = replaceTokens(value, 'REDACTED_IP', addressFinder(isIpRunCode, ipv6InRun));
  return replaceTokens(ipv6, 'REDACTED_IP', addressFinder(isDottedRunCode, ipv4InRun));
}

function redactMacAddresses(value: string): string {
  const find = (text: string, from: number): TokenMatch | null => {
    const mac = /(?:[A-F0-9]{2}:){5}[A-F0-9]{2}/gi;
    mac.lastIndex = from;
    for (let match = mac.exec(text); match; match = mac.exec(text)) {
      const start = match.index;
      const end = start + match[0].length;
      if (!isKeyStart(text, start) || (end < text.length && isWordCode(text.charCodeAt(end)))) {
        // A match can begin in the middle of a word such as `mac:aa:...`, consuming the
        // prefix's final letters. Resume one character later so the real address is considered.
        mac.lastIndex = start + 1;
        continue;
      }
      return { start, end, resume: end };
    }
    return null;
  };
  return replaceTokens(value, 'REDACTED_MAC', find);
}

const PII_PATTERNS: Redaction[] = [
  [/\b(git|hg|svn)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1@[REDACTED_HOST]'],
  // The local part starts only where its character run starts (see the token prefixes above).
  [/(?<![\w.%+-])[\w.%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]'],
  redactIpAddresses,
  // A MAC address is a hardware identifier, not an IP address: masked with its own label.
  redactMacAddresses,
  [/\/Users\/(?:[^\s/"]|"(?![,}\]:\s]|$))+/gi, '/Users/[REDACTED_USER]'],
  [/\/home\/(?:[^\s/"]|"(?![,}\]:\s]|$))+/g, '/home/[REDACTED_USER]'],
  [/([A-Z]:\\+Users\\+)(?:[^\s\\"]|"(?![,}\]:\s]|$))+/gi, '$1[REDACTED_USER]'],
];

function applyRedactions(value: string, redactions: Redaction[]): string {
  return redactions.reduce(
    (redacted, redaction) =>
      typeof redaction === 'function'
        ? redaction(redacted)
        : redacted.replace(redaction[0], redaction[1] as string),
    value
  );
}

/**
 * What replaces text whose redaction threw. Logging must never throw, and text that could not be
 * redacted must never be written, so the whole text is withheld and only its length is kept.
 */
export function withheldText(value: string): string {
  return `[REDACTED: ${value.length} characters withheld because redaction failed]`;
}

/** Runs `redact`, withholding the text instead of letting any error escape. */
function failSafe(value: string, redact: (value: string) => string): string {
  try {
    return redact(value);
  } catch {
    return withheldText(value);
  }
}

export function redactSecrets(value: string): string {
  return failSafe(value, (text) => applyRedactions(text, secretPatterns(text)));
}

export function redactPii(value: string): string {
  return failSafe(value, (text) => applyRedactions(text, PII_PATTERNS));
}

export function redactAll(value: string): string {
  return failSafe(value, (text) =>
    applyRedactions(applyRedactions(text, secretPatterns(text)), PII_PATTERNS)
  );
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
  'Authorization',
  '*.Authorization',
  '["Proxy-Authorization"]',
  '["proxy-authorization"]',
  '*["proxy-authorization"]',
  '*["Proxy-Authorization"]',
  'cookie',
  'Cookie',
  '*.cookie',
  '*.Cookie',
  '*["set-cookie"]',
  '["Set-Cookie"]',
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
