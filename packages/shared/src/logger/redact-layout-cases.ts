/**
 * Key/value layouts for the redaction regression corpus (test-only; no package entry imports it).
 * `redact.main-layout-corpus.json` records, as a bitset in this enumeration order, which inputs
 * origin/main's `redactSecrets` redacts; the test checks the current patterns against it.
 */

export const LAYOUT_SECRET = 'FAKEVALUE7';

export const LAYOUT_DIMENSIONS = {
  keys: ['password', 'Password', 'token', 'api_key', 'client_secret', 'authorization'],
  keyQuotes: ['bare', 'double', 'single', 'escaped'],
  before: ['', ' ', '\t', '\n', '\r\n'],
  separators: [':', '='],
  after: ['', ' ', '\t', '\n', '\r\n', '\n  ', '\r\n\t'],
  values: ['unquoted', 'double', 'single', 'escaped', 'bearer', 'basic', 'two-words', 'commented'],
  wrappers: ['raw', 'object', 'nested', 'yaml', 'remote', 'npm'],
  encodings: ['plain', 'serialized'],
} as const;

export type LayoutCase = {
  index: number;
  key: string;
  keyQuote: string;
  before: string;
  separator: string;
  after: string;
  value: string;
  wrapper: string;
  encoding: string;
  input: string;
};

function quoteKey(key: string, style: string): string {
  if (style === 'double') return `"${key}"`;
  if (style === 'single') return `'${key}'`;
  if (style === 'escaped') return `\\"${key}\\"`;
  return key;
}

function valueText(style: string): string {
  if (style === 'double') return `"${LAYOUT_SECRET}"`;
  if (style === 'single') return `'${LAYOUT_SECRET}'`;
  if (style === 'escaped') return `\\"${LAYOUT_SECRET}\\"`;
  if (style === 'bearer') return `Bearer ${LAYOUT_SECRET}`;
  if (style === 'basic') return `basic ${LAYOUT_SECRET}`;
  if (style === 'two-words') return `${LAYOUT_SECRET} ${LAYOUT_SECRET}`;
  if (style === 'commented') return `${LAYOUT_SECRET} # generated`;
  return LAYOUT_SECRET;
}

function wrap(pair: string, wrapper: string): string {
  if (wrapper === 'object') return `{${pair}}`;
  if (wrapper === 'nested') return `{\n  "outer": {\n    ${pair},\n    "other": 1\n  }\n}`;
  if (wrapper === 'yaml') return `config:\n  ${pair}\n  other: x`;
  // Command output that prefixes every line, as Git and npm do.
  if (wrapper === 'remote') return pair.replace(/^|(?<=\n)/g, 'remote: ');
  if (wrapper === 'npm') return pair.replace(/^|(?<=\n)/g, 'npm ERR! ');
  return pair;
}

/** Every layout, in the fixed order the corpus bitset uses. */
export function* layoutCases(): Generator<LayoutCase> {
  const d = LAYOUT_DIMENSIONS;
  let index = 0;
  for (const key of d.keys)
    for (const keyQuote of d.keyQuotes)
      for (const before of d.before)
        for (const separator of d.separators)
          for (const after of d.after)
            for (const value of d.values)
              for (const wrapper of d.wrappers)
                for (const encoding of d.encodings) {
                  const pair = `${quoteKey(key, keyQuote)}${before}${separator}${after}${valueText(value)}`;
                  const text = wrap(pair, wrapper);
                  const input = encoding === 'serialized' ? JSON.stringify({ msg: text }) : text;
                  yield {
                    index,
                    key,
                    keyQuote,
                    before,
                    separator,
                    after,
                    value,
                    wrapper,
                    encoding,
                    input,
                  };
                  index += 1;
                }
}
