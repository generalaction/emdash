/**
 * Properties of log redaction (`redactSecrets`, `redactAll`), for every secret shape the redactor
 * names, in every surrounding context, raw and nested in JSON strings serialized once or twice
 * (after any whitespace character, raw or written as any JSON escape, and beside other fields of
 * any content):
 * - no six characters of the secret's value survive, located by position;
 * - outside the replaced spans the output is the input, byte for byte, so a serialized line stays
 *   valid JSON;
 * - redaction is idempotent and never withholds a line it can scan;
 * - text without secrets passes through unchanged.
 *
 * Secret-shaped strings are assembled from parts at run time, so this file holds no literal that
 * looks like a credential.
 *
 * Guards (each fails with the defect put back):
 * - 12c06cc15e (#3576) a value after `key:\r\r\n` (terminal line ending) was not redacted
 * - 1644ad0253 (#3576) a PEM block with a dashed comment or divider line inside was not redacted
 * - e67c6d5d4f (#3456) a stack trace after `Error: token:` was redacted as the token's value
 * - 86b3c2d41c (#3456) a value on the line after its key was written in full
 * - 7fc9cdbc3b (#3456) dash-prefixed vendor tokens (`sk-…`) were no longer detected
 * - ba23233f0f (#3456) vendor header families (`X-Amz-Security-Token: Negotiate …`) kept their values
 * - 3f0cd0aab2 (#3456) `Cookie` and `Proxy-Authorization` header values were kept
 * - 8824ca1055 (#3456) a credential header with a non-Bearer scheme kept its value
 * - 4c2c29e4e6 (#3456) percent-encoded credentials in logged URLs were kept
 * - 935b5d211d (#3366) credentials in `scheme://user:pass@host` URLs were kept
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { redactAll, redactSecrets, withheldText } from './redact';

const alnum = (min: number, max: number) =>
  fc.stringMatching(new RegExp(`^[A-Za-z0-9]{${min},${max}}$`));
/** A credential value: starts with `Q` so it is never a word the redactor or a context uses. */
const value = alnum(10, 24).map((body) => `Q${body}`);

const join = (...parts: string[]) => parts.join('');

/**
 * `text` holds the secret; `lineValue` marks shapes whose value runs to the end of its line by
 * design (credential headers, a value alone on its line), so only a line break may follow them.
 * `headerPosition` marks vendor header families (`X-…-Token`), which are redacted only where a
 * header can start: a line start, after indentation, or after a one-word prefix such as `remote:`.
 * `spaceDelimited` marks a percent-encoded header value, which runs to a blank, `&` or line end.
 * `nextLine` marks a value on the line after its key, read across a line break written as a raw
 * break or as `\n` / `\r`.
 */
type Shape = {
  text: string;
  secret: string;
  lineValue?: boolean;
  headerPosition?: boolean;
  spaceDelimited?: boolean;
  nextLine?: boolean;
};

const keyName = fc.constantFrom(
  'password',
  'Password',
  'PASSWORD',
  'passphrase',
  'token',
  'secret',
  'api_key',
  'api-key',
  'apikey',
  'access_token',
  'refresh-token',
  'client_secret'
);
/** Keys in a credential header family (`access_token`, `api-key`): at a line start they are read as
 * a header, whose value runs to the end of the line. */
const headerFamilyKey = (key: string) => /[-_](?:token|api-?key|key|secret)$/i.test(key);

const separator = fc.constantFrom('=', ':', ': ', ' = ', ':\t');
const lineBreak = fc.constantFrom('\n', '\r\n', '\r\r\n');

/** An auth scheme word before the value, after a blank or a tab. */
const scheme = fc.constantFrom('', 'Bearer ', 'bearer\t', 'token ', 'Basic\t');

const keyValue = fc
  .tuple(keyName, separator, scheme, value)
  .map(([key, sep, word, secret]): Shape => ({
    text: join(key, sep, word, secret),
    secret,
    lineValue: headerFamilyKey(key),
  }));

/** A JSON-quoted value may itself hold an escaped quote; the part after it is checked too. */
const quotedKeyValue = fc
  .tuple(
    keyName,
    fc.constantFrom(':', ': ', ' : '),
    value,
    fc.constantFrom('"', "'"),
    fc.option(alnum(6, 12), { nil: undefined })
  )
  .map(([key, sep, secret, q, afterQuote]): Shape => {
    if (q === "'") {
      return { text: join(key, sep, q, secret, q), secret, lineValue: headerFamilyKey(key) };
    }
    const inner = afterQuote === undefined ? secret : join(secret, '"', 'R', afterQuote);
    return {
      text: join('"', key, '"', sep, JSON.stringify(inner)),
      secret: afterQuote === undefined ? secret : join('R', afterQuote),
    };
  });

/** Credential headers as a JSON array of values or a HAR-style name/value pair, in either order. */
const jsonHeaderShape = fc
  .tuple(
    fc.constantFrom('Authorization', 'authorization', 'Cookie', 'X-Api-Key'),
    fc.constantFrom('array', 'name-value', 'value-name'),
    value
  )
  .map(([name, form, secret]): Shape => {
    const quoted = JSON.stringify(join('Bearer ', secret));
    const text =
      form === 'array'
        ? join('{"', name, '":[', quoted, ']}')
        : form === 'name-value'
          ? join('{"name":"', name, '","value":', quoted, '}')
          : join('{"value":', quoted, ',"name":"', name, '"}');
    return { text, secret };
  });

const header = fc
  .tuple(
    fc.constantFrom(
      'Authorization',
      'authorization',
      'Proxy-Authorization',
      'Cookie',
      'X-GitHub-Token',
      'X-Api-Key',
      'X-Amz-Security-Token',
      'X-Hub-Signature-256'
    ),
    fc.constantFrom('', 'Basic ', 'Bearer ', 'bearer ', 'Token ', 'Negotiate ', 'NTLM ', 'Digest '),
    value
  )
  .map(([name, scheme, secret]): Shape => ({
    text: join(name, ': ', scheme, secret),
    secret,
    lineValue: true,
    headerPosition: name.startsWith('X-'),
  }));

/** A key whose value sits alone on the next, indented line (YAML dumps, wrapped output). */
const nextLineValue = fc
  .tuple(keyName, fc.constantFrom(':', ''), lineBreak, fc.constantFrom('  ', '\t', '    '), value)
  .map(([key, colon, br, indent, secret]): Shape => ({
    text: join(key, colon || ':', br, indent, secret),
    secret,
    lineValue: true,
    nextLine: true,
  }));

const vendorToken = fc.oneof(
  alnum(36, 40).map((body) => join('gh', 'p_', body)),
  alnum(22, 30).map((body) => join('github', '_pat_', body)),
  alnum(20, 30).map((body) => join('glp', 'at-', body)),
  alnum(36, 40).map((body) => join('np', 'm_', body)),
  fc.stringMatching(/^[A-Z0-9]{16}$/).map((body) => join('AK', 'IA', body)),
  alnum(20, 30).map((body) => join('sk', '_live_', body)),
  alnum(20, 30).map((body) => join('sk-', 'ant-', body)),
  alnum(20, 30).map((body) => join('sk', '-', body)),
  alnum(20, 30).map((body) => join('xo', 'xb-', body)),
  fc
    .tuple(alnum(8, 16), alnum(8, 16), alnum(8, 16))
    .map(([a, b, c]) => join('ey', 'J', a, '.', 'ey', 'J', b, '.', c))
);
const token = vendorToken.map((secret): Shape => ({ text: secret, secret }));

const credentialUrl = fc
  .tuple(fc.constantFrom('https', 'postgres', 'redis', 'mongodb+srv'), value)
  .map(([scheme, secret]): Shape => ({
    text: join(scheme, '://user:', secret, '@db.example.invalid/x'),
    secret,
  }));

const percentEncoded = fc
  .tuple(fc.constantFrom('password%3D', 'access_token%3D', 'Authorization%3A%20Bearer%20'), value)
  .map(([lead, secret]): Shape => ({
    text: join('/cb?x=1&', lead, secret),
    secret,
    spaceDelimited: true,
  }));

/** A PEM block, possibly with a dashed comment or divider line inside it. */
const pemBlock = fc
  .tuple(
    fc.constantFrom('RSA PRIVATE KEY', 'PRIVATE KEY', 'PGP PRIVATE KEY BLOCK', 'X'),
    fc.constantFrom('', 'Comment: -----\n', '----------\n', 'Proc-Type: 4,ENCRYPTED\n'),
    value
  )
  .map(([label, extra, secret]): Shape => ({
    text: join(
      '-----',
      'BEGIN ',
      label,
      '-----\n',
      extra,
      secret,
      '\n-----',
      'END ',
      label,
      '-----'
    ),
    secret,
  }));

const shape = fc.oneof(
  keyValue,
  quotedKeyValue,
  jsonHeaderShape,
  header,
  nextLineValue,
  token,
  credentialUrl,
  percentEncoded,
  pemBlock
);

/**
 * Whitespace and separators that can stand between earlier text and the secret: every JavaScript
 * whitespace control character (each serializes to an escape such as `\n`, `\t` or `\u000b`),
 * other separators, and line breaks followed by indentation.
 */
const leadSeparator = fc.constantFrom(
  ' ',
  '\t',
  '\n',
  '\r',
  '\r\n',
  '\f',
  '\v',
  '\n\t',
  '\n  ',
  '\t\t',
  '(',
  '[',
  ', ',
  '; ',
  '| '
);
/** Text before the secret: nothing, or a lead ending in a separator. */
const before = fc.oneof(
  fc.constant(''),
  fc
    .tuple(
      fc.constantFrom('request failed:', 'remote:', '>', 'debug1:', 'npm ERR!', 'x', 'value 42'),
      leadSeparator
    )
    .map(([text, sep]) => `${text}${sep}`)
);
/**
 * Header families are read only where a header can start: a line start, then indentation or a
 * one-word prefix. A tab after other text on the line is not a line start.
 */
const beforeHeader = fc.oneof(
  fc.constantFrom('', 'remote: ', '> ', 'debug1: ', '  '),
  fc
    .tuple(
      fc.constantFrom('', 'earlier line'),
      fc.constantFrom('\n', '\r\n', '\n  ', '\n\t', '\t'),
      fc.constantFrom('', 'remote: ')
    )
    .filter(
      ([text, br, prefix]) => (text === '' || br.includes('\n')) && !(/[ \t]$/.test(br) && prefix)
    )
    .map((parts) => parts.join(''))
);
/** Text after the secret, starting with a delimiter. */
const after = fc.constantFrom('', ' (retrying)', '\nnext line', '\r\nnext line', ', then', ' ');
const afterSpaceDelimited = fc.constantFrom('', ' (retrying)', '\nnext line', '&y=2');
const afterLineValue = fc.constantFrom('', '\nnext line', '\r\nnext line', '\r\r\nnext line');

/** How a JSON writer spells a whitespace or control character: `\n`, `\u000a` or `\u000A`. */
type EscapeStyle = 'short' | 'lower' | 'upper';

function escapeChar(char: string, style: EscapeStyle): string {
  const short = JSON.stringify(char).slice(1, -1);
  if (style === 'short' || short.length === 1) return short;
  const hex = char.charCodeAt(0).toString(16).padStart(4, '0');
  return `\\u${style === 'upper' ? hex.toUpperCase() : hex}`;
}

/** `text` as a JSON string, whitespace and control characters spelled in `style`. */
function jsonString(text: string, style: EscapeStyle): string {
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (char === '"' || char === '\\') out += `\\${char}`;
    else if (code < 0x20 || char === '\u2028' || char === '\u2029') out += escapeChar(char, style);
    else out += char;
  }
  return `"${out}"`;
}

/** One level of nesting: the text as a field of an object, an array item, or a bare string. */
type Wrapper = 'object' | 'array' | 'string' | 'fields';
type Level = { wrapper: Wrapper; style: EscapeStyle; other: string };

function wrap(text: string, level: Level): string {
  const msg = jsonString(text, level.style);
  const other = jsonString(level.other, level.style);
  switch (level.wrapper) {
    case 'object':
      return `{"msg":${msg},"level":30}`;
    case 'array':
      return `[${other},${msg}]`;
    case 'string':
      return msg;
    case 'fields':
      return `{"err":${other},"msg":${msg}}`;
  }
}

function serialize(text: string, levels: Level[]): string {
  return levels.reduce(wrap, text);
}

/**
 * Other fields beside the secret, built from material no redaction pattern can match: plain
 * lower-case nouns (no key or header names, no `=`, `:`, `@`, `.` or `/`), small integers and
 * booleans, joined by spaces, optionally ending in a lone quote or backslash. They must not change
 * how the secret's field is read; an example test below checks that redaction leaves every word
 * and every shape unchanged.
 */
const OTHER_WORDS = ['apple', 'river', 'window', 'garden', 'paper', 'music', 'cloud', 'forest'];
const OTHER_ENDS = ['', '"', '\\'];
const otherWord = fc.oneof(
  fc.constantFrom(...OTHER_WORDS),
  fc.integer({ min: 0, max: 999 }).map(String),
  fc.boolean().map(String)
);
const otherField = fc
  .tuple(fc.array(otherWord, { maxLength: 3 }), fc.constantFrom(...OTHER_ENDS))
  .map(([words, end]) => `${words.join(' ')}${end}`);

const level = fc.record({
  wrapper: fc.constantFrom<Wrapper>('object', 'array', 'string', 'fields'),
  style: fc.constantFrom<EscapeStyle>('short', 'lower', 'upper'),
  other: otherField,
});
const levels = (max: number) => fc.array(level, { maxLength: max });

/** Placeholders the redactor writes. */
const PLACEHOLDER =
  /\[REDACTED(?:_[A-Z_]+)?\]|\[REDACTED: \d+ characters withheld because redaction failed\]/;

/**
 * Checks `output` against `input`: every run of output between placeholders is found in the input,
 * in order (so nothing outside a replaced span changed), and no run covers six or more characters
 * of the input where `secret` sits.
 */
function expectRedacted(input: string, output: string, secret: string): void {
  const secretAt = input.indexOf(secret);
  let cursor = 0;
  for (const segment of output.split(PLACEHOLDER)) {
    if (segment === '') continue;
    const at = input.indexOf(segment, cursor);
    expect(at, `output text not in the input: ${JSON.stringify(segment)}`).toBeGreaterThanOrEqual(
      0
    );
    if (secretAt >= 0) {
      const overlap =
        Math.min(at + segment.length, secretAt + secret.length) - Math.max(at, secretAt);
      expect(overlap, `secret kept in ${JSON.stringify(segment)}`).toBeLessThan(6);
    }
    cursor = at + segment.length;
  }
}

/** Plain text that every JSON level writes unchanged, to find where a level's content sits. */
const MARK = 'ZqMARKqZ';

/**
 * Where redaction removes more than the value, so the text after it and the inner levels are not
 * checked (both are the same on main and kept as they are):
 * - a header-style value (one that runs to the end of its line) ending directly at the closing
 *   quote of a string nested inside another string: the inner closing quote is removed too;
 * - a value followed by a line break written as a `\u000a` / `\u000d` escape: the text after the
 *   break on that line is removed too.
 */
function removesMoreThanValue(s: Shape, tail: string, nesting: Level[]): boolean {
  const endsNestedString =
    s.lineValue === true && tail === '' && nesting[0]?.wrapper === 'string' && nesting.length >= 2;
  const unicodeBreakAfter =
    /^[\r\n]/.test(tail) && nesting.length > 0 && nesting[0].style !== 'short';
  return endsNestedString || unicodeBreakAfter;
}

/** The field of `parsed` that holds the next level's text, and its other fields. */
function unwrap(parsed: unknown, level: Level): { text: unknown; rest: unknown } {
  switch (level.wrapper) {
    case 'object': {
      const { msg, ...rest } = parsed as Record<string, unknown>;
      return { text: msg, rest };
    }
    case 'array': {
      const [other, msg, ...more] = parsed as unknown[];
      return { text: msg, rest: [other, ...more] };
    }
    case 'string':
      return { text: parsed, rest: undefined };
    case 'fields': {
      const { msg, ...rest } = parsed as Record<string, unknown>;
      return { text: msg, rest };
    }
  }
}

/**
 * Checks that redaction kept the log line around the secret. Always: the output is not empty,
 * everything before the shape (`lead`, with every level's opening and other fields) is byte for
 * byte intact, and the outer level still parses as what it was (the same keys, the other fields
 * unchanged, the message still text). Outside the two cases where redaction removes more than the
 * value (`removesMoreThanValue`), also: everything after the shape (`tail`, with every level's
 * closing) is intact, and every level parses, down to text that starts with `lead` and ends with
 * `tail`.
 */
function expectLineKept(
  output: string,
  lead: string,
  tail: string,
  nesting: Level[],
  removesMore: boolean
): void {
  expect(output).not.toBe('');
  const [before] = serialize(`${lead}${MARK}`, nesting).split(MARK);
  expect(output.startsWith(before), `start changed: ${JSON.stringify(output)}`).toBe(true);
  if (nesting.length > 0) {
    const outer = nesting[nesting.length - 1];
    const original = unwrap(JSON.parse(serialize(MARK, nesting)), outer);
    const kept = unwrap(JSON.parse(output), outer);
    expect(kept.rest).toEqual(original.rest);
    expect(typeof kept.text).toBe('string');
  }
  if (removesMore) return;
  const [, after] = serialize(`${MARK}${tail}`, nesting).split(MARK);
  expect(output.endsWith(after), `end changed: ${JSON.stringify(output)}`).toBe(true);
  let text: unknown = output;
  for (const level of [...nesting].reverse()) {
    text = unwrap(JSON.parse(text as string), level).text;
    expect(typeof text).toBe('string');
  }
  const inner = text as string;
  expect(inner.startsWith(lead) && inner.endsWith(tail), JSON.stringify(inner)).toBe(true);
}

/**
 * A value on the next line is read across a break written as `\n` (not `\u000a`), and not at the
 * end of a JSON string that is the whole content of another JSON string.
 */
const nextLineReadable = (nesting: Level[]): boolean =>
  nesting.every((l) => l.style === 'short') &&
  !(nesting.length > 1 && nesting[0].wrapper === 'string');

/** The slow-property timeout from the testing workflow: it scales with the run count. */
const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const LIMITS = { interruptAfterTimeLimit: 0.8 * TIMEOUT, markInterruptAsFailure: true };

describe('log redaction', () => {
  it('leaves every other-field word and shape unchanged', () => {
    const words = [...OTHER_WORDS, '0', '42', '999', 'true', 'false'];
    const shapes = [
      '',
      ...words,
      ...words.flatMap((a) => words.map((b) => `${a} ${b}`)),
      ...words.map((w) => `${w} ${w} ${w}`),
    ].flatMap((text) => OTHER_ENDS.map((end) => `${text}${end}`));
    for (const text of shapes) {
      for (const line of [text, JSON.stringify(text), JSON.stringify(JSON.stringify(text))]) {
        expect(redactSecrets(line)).toBe(line);
        expect(redactAll(line)).toBe(line);
      }
    }
  });

  it('removes every secret shape in every context and nesting', { timeout: TIMEOUT }, () => {
    fc.assert(
      fc.property(
        shape.chain((s) =>
          fc.tuple(
            fc.constant(s),
            s.headerPosition ? beforeHeader : before,
            s.lineValue ? afterLineValue : s.spaceDelimited ? afterSpaceDelimited : after
          )
        ),
        levels(2),
        ([s, lead, tail], nesting) => {
          fc.pre(!s.nextLine || nextLineReadable(nesting));
          const line = serialize(`${lead}${s.text}${tail}`, nesting);
          for (const redact of [redactSecrets, redactAll]) {
            const out = redact(line);
            expect(out).not.toBe(withheldText(line));
            expectRedacted(line, out, s.secret);
            expectLineKept(out, lead, tail, nesting, removesMoreThanValue(s, tail, nesting));
            expect(redact(out)).toBe(out);
          }
        }
      ),
      LIMITS
    );
  });

  const HEADER_START = /(?:[\n\r\v\f]|\\(?:[nrf]|u000[abcdABCD]))(?:[ \t]|\\t|\\u0009|\\u0020)*$/;

  it(
    'removes every secret shape after any text, raw or serialized twice',
    { timeout: TIMEOUT },
    () => {
      // Separators before the secret, raw or already written as escapes in the text.
      const whitespace = fc.constantFrom(
        ' ',
        '\t',
        '\n',
        '\r',
        '\v',
        '\f',
        '\b',
        '\u00a0',
        '\u2028',
        '\u2029',
        '\\n',
        '\\t',
        '\\r',
        '\\f',
        '\\b',
        '\\u000a',
        '\\u000A',
        '\\u000b',
        '\\u000B',
        '\\u0009',
        '\\u0020'
      );
      const text = fc.oneof(
        fc.constantFrom('', 'error', 'x', 'request failed:', '"', '\\', 'a\\'),
        fc.string({ unit: 'grapheme-ascii', maxLength: 12 })
      );
      fc.assert(
        fc.property(
          fc.oneof(keyValue, quotedKeyValue, jsonHeaderShape, nextLineValue, token, header),
          text,
          fc.array(whitespace, { minLength: 1, maxLength: 3 }).map((run) => run.join('')),
          levels(2),
          (s, lead, space, nesting) => {
            fc.pre(!s.nextLine || nextLineReadable(nesting));
            // A header family is read only where a header can start: after a line break.
            // A line ends right before it (a break, raw or escaped, then only indentation).
            fc.pre(!s.headerPosition || HEADER_START.test(space));
            const line = serialize(`${lead}${space}${s.text}`, nesting);
            const out = redactAll(line);
            expectRedacted(line, out, s.secret);
            // A random lead may hold text `redactAll` masks itself (an address); then only the
            // levels around it are checked.
            expectLineKept(
              out,
              redactAll(lead) === lead ? `${lead}${space}` : '',
              '',
              nesting,
              removesMoreThanValue(s, '', nesting)
            );
            expect(redactAll(out)).toBe(out);
          }
        ),
        LIMITS
      );
    }
  );

  const word = fc.constantFrom(
    'build',
    'failed',
    'retrying',
    'in',
    'the',
    'worktree',
    'branch',
    'main',
    'status',
    'exit',
    'code',
    'Error:',
    'warning:',
    '1.2.13',
    '42',
    '12:34:56',
    '2026-12-03T05:19:41.000Z',
    '(ok)',
    '-',
    '--force',
    'a-b-c',
    'x.y.z',
    '#3589',
    '`git status`',
    'tokenCount',
    'sessionId',
    'hasToken'
  );
  const stackFrame = fc
    .tuple(fc.constantFrom('run', 'Object.<anonymous>', 'async main'), fc.nat(999), fc.nat(99))
    .map(([fn, line, col]) => `    at ${fn} (/app/dist/main.js:${line + 1}:${col + 1})`);
  const prose = fc.array(word, { minLength: 1, maxLength: 10 }).map((w) => w.join(' '));
  /** An error whose message ends in a key-like word, then its stack: the stack is not a value. */
  const keyLikeError = fc
    .tuple(
      fc.constantFrom('', 'remote: '),
      fc.constantFrom('Error: token:', 'TypeError: password:', 'Missing secret:'),
      fc.array(stackFrame, { minLength: 1, maxLength: 3 })
    )
    .map(([prefix, message, frames]) => [message, ...frames].map((line) => `${prefix}${line}`));
  const block = fc.oneof(
    { weight: 3, arbitrary: prose.map((line) => [line]) },
    { weight: 1, arbitrary: stackFrame.map((line) => [line]) },
    { weight: 1, arbitrary: keyLikeError }
  );
  const secretFreeText = fc
    .tuple(fc.array(block, { minLength: 1, maxLength: 4 }), lineBreak)
    .map(([blocks, br]) => blocks.flat().join(br));

  it('leaves text without secrets unchanged, raw and nested', { timeout: TIMEOUT }, () => {
    fc.assert(
      fc.property(secretFreeText, levels(1), (text, nesting) => {
        // Line breaks written as `\n`, the way JSON.stringify writes them.
        const line = serialize(
          text,
          nesting.map((l) => ({ ...l, style: 'short', other: 'ok' }))
        );
        expect(redactSecrets(line)).toBe(line);
        expect(redactAll(line)).toBe(line);
      }),
      LIMITS
    );
  });
});
