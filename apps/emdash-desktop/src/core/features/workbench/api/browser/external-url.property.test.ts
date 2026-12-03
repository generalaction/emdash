// Laws: a URL with balanced parens followed by prose normalises to exactly that URL; an indented
// `Label:` line below a URL is never joined onto it; a URL wrapped onto an indented next line, or
// after a segment break, is rejoined exactly. (The logic now lives in
// packages/core/src/services/preview-detection/api/terminal-url.ts.)
//
// Guards:
// - eca4bd0025 (#2333) a balanced trailing `)` was trimmed as punctuation.
// - 8747654e3f (#2333) prose and punctuation after a link were kept in it.
// - 5d9835deef (#2503) an indented label line was joined onto the URL above it.
// - ba9d5df6e7 (#2503) a URL wrapped across lines was cut at the line break.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeExternalHttpUrl } from './external-url';

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'.split('');
const alnumArb = fc.constantFrom(...ALNUM);
const wordArb = fc.string({ unit: alnumArb, minLength: 1, maxLength: 6 });
const segmentCharArb = fc.constantFrom(...ALNUM, '-', '_', '~', '.');
/** A path segment, optionally holding one balanced `(...)` group (Wikipedia-style). */
const segmentArb = fc.oneof(
  fc
    .tuple(wordArb, fc.string({ unit: segmentCharArb, maxLength: 4 }), wordArb)
    .map((p) => p.join('')),
  fc.tuple(wordArb, wordArb).map(([name, inner]) => `${name}_(${inner})`),
  fc.tuple(wordArb, wordArb, wordArb).map(([a, b, c]) => `${a}(${b})${c}`)
);

/** Absolute http(s) URLs with balanced parentheses that end in a letter, digit or `)`. */
const urlArb = fc
  .record({
    scheme: fc.constantFrom('http', 'https'),
    host: fc.array(wordArb, { minLength: 1, maxLength: 3 }).map((labels) => labels.join('.')),
    path: fc.array(segmentArb, { maxLength: 4 }),
    query: fc.option(fc.array(fc.tuple(wordArb, wordArb), { minLength: 1, maxLength: 2 }), {
      nil: undefined,
      freq: 2,
    }),
    fragment: fc.option(wordArb, { nil: undefined, freq: 2 }),
  })
  .map(({ scheme, host, path, query, fragment }) => {
    let url = `${scheme}://${host}`;
    if (path.length > 0) url += `/${path.join('/')}`;
    if (query) url += `?${query.map(([k, v]) => `${k}=${v}`).join('&')}`;
    if (fragment) url += `#${fragment}`;
    return url;
  });

/** Prose a terminal or chat prints right after a URL. */
const proseArb = fc.oneof(
  fc.constantFrom('', '.', ',', '!', '?', ';', ':', ')', ').', '),', '"', "'", '>', '}'),
  fc
    .tuple(fc.constantFrom(' ', '\t', ' (', '\t('), fc.string({ maxLength: 8 }))
    .map((p) => p.join('')),
  fc
    .tuple(fc.constantFrom(').', '.', ','), fc.constantFrom(' ', '\t'), wordArb)
    .map((p) => p.join(''))
);

/** An indented `Label: value` line printed under a URL (issue trackers, CLIs). */
const labelLineArb = fc
  .tuple(
    fc.constantFrom('\n', '\r\n'),
    fc.constantFrom(' ', '  ', '\t', '    '),
    fc.constantFrom('Status', 'Assignee', 'PR', 'url', 'x-trace', 'Due_date'),
    fc.constantFrom(': Todo', ':', ': https://example.com/other')
  )
  .map((p) => p.join(''));

const SEGMENT_BREAK = /[-._~:/?#[\]@!$&'()*+,;=%]/;

describe('external url normalisation laws', () => {
  it('for every URL u with balanced parens followed by prose, normalising returns exactly u', () => {
    fc.assert(
      fc.property(urlArb, proseArb, (url, prose) => {
        expect(normalizeExternalHttpUrl(`${url}${prose}`)).toBe(url);
      })
    );
  });

  it('for every URL u ending in a letter or digit, an indented label line below it is never joined', () => {
    fc.assert(
      fc.property(
        urlArb.filter((url) => /[A-Za-z0-9]$/.test(url)),
        labelLineArb,
        (url, labelLine) => {
          expect(normalizeExternalHttpUrl(`${url}${labelLine}`)).toBe(url);
        }
      )
    );
  });

  it('for every URL u wrapped onto an indented next line, or wrapped after a segment break, normalising rejoins exactly u', () => {
    fc.assert(
      fc.property(
        urlArb,
        fc.nat(),
        fc.constantFrom('', ' ', '  ', '\t'),
        fc.constantFrom('\n', '\r\n'),
        (url, rawIndex, indent, newline) => {
          const start = url.indexOf('://') + 3;
          fc.pre(url.length - start >= 2);
          const index = start + 1 + (rawIndex % (url.length - start - 1));
          const previous = url[index - 1];
          // Unindented wraps are only joined at a URL segment break (else it is the next line).
          fc.pre(indent !== '' || SEGMENT_BREAK.test(previous));
          const wrapped = `${url.slice(0, index)}${newline}${indent}${url.slice(index)}`;
          expect(normalizeExternalHttpUrl(wrapped)).toBe(url);
        }
      )
    );
  });
});
