import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { StatusParser } from '#runtimes/git/api';
import { buildStatusState } from './status';

// Properties of the `git status --porcelain=v2 -z` pipeline (StatusParser → buildStatusState).
//
// P1 (chunking): for every list of entries and every split of the byte stream into chunks,
//   StatusParser yields the same entries as for the whole stream, equal to the generated
//   ones — for paths with spaces, newlines, non-ASCII and prototype names.
// P2 (prototype keys): for every list of entries, buildStatusState's `entries` has exactly
//   one own enumerable key per distinct current path, including `__proto__`,
//   `constructor`, `toString`, `hasOwnProperty`, and each value names its own path.
//
// Guards:
// - caeb3a0a0d (#3483): a file named `__proto__` replaced the dictionary's prototype and
//   vanished from the changes view.

const params = { seed: 0x3483, numRuns: Number(process.env.FC_NUM_RUNS ?? 100) };

const PROTO_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];

const segmentArb = fc.oneof(
  { weight: 2, arbitrary: fc.constantFrom(...PROTO_NAMES) },
  {
    weight: 3,
    arbitrary: fc
      .string({
        unit: fc.oneof(
          fc.constantFrom(' ', '\n', '\t', 'é', '日', '.', '-'),
          fc.stringMatching(/^[a-z]$/)
        ),
        minLength: 1,
        maxLength: 8,
      })
      .filter((segment) => segment !== '.' && segment !== '..'),
  }
);
const pathArb = fc
  .array(segmentArb, { minLength: 1, maxLength: 3 })
  .map((segments) => segments.join('/'));

const codeArb = fc.constantFrom('.', 'M', 'A', 'D', 'R', 'T');
const oid = 'a'.repeat(40);

type Generated =
  | { kind: 'ordinary'; x: string; y: string; path: string }
  | { kind: 'rename'; x: string; y: string; path: string; orig: string }
  | { kind: 'untracked'; path: string }
  | { kind: 'unmerged'; x: string; y: string; path: string };

const entryArb: fc.Arbitrary<Generated> = fc.oneof(
  fc.record({ kind: fc.constant('ordinary' as const), x: codeArb, y: codeArb, path: pathArb }),
  fc.record({
    kind: fc.constant('rename' as const),
    x: fc.constant('R'),
    y: codeArb,
    path: pathArb,
    orig: pathArb,
  }),
  fc.record({ kind: fc.constant('untracked' as const), path: pathArb }),
  fc.record({
    kind: fc.constant('unmerged' as const),
    x: fc.constantFrom('U', 'A', 'D'),
    y: fc.constantFrom('U', 'A', 'D'),
    path: pathArb,
  })
);

function serialize(entry: Generated): string {
  switch (entry.kind) {
    case 'ordinary':
      return `1 ${entry.x}${entry.y} N... 100644 100644 100644 ${oid} ${oid} ${entry.path}\0`;
    case 'rename':
      return (
        `2 ${entry.x}${entry.y} N... 100644 100644 100644 ${oid} ${oid} R100 ${entry.path}\0` +
        `${entry.orig}\0`
      );
    case 'untracked':
      return `? ${entry.path}\0`;
    case 'unmerged':
      return (
        `u ${entry.x}${entry.y} N... 100644 100644 100644 100644 ${oid} ${oid} ${oid} ` +
        `${entry.path}\0`
      );
  }
}

function expected(entry: Generated) {
  const norm = (code: string) => (code === '.' ? ' ' : code);
  switch (entry.kind) {
    case 'ordinary':
      return { x: norm(entry.x), y: norm(entry.y), path: entry.path };
    case 'rename':
      return { x: norm(entry.x), y: norm(entry.y), rename: entry.path, path: entry.orig };
    case 'untracked':
      return { x: '?', y: '?', path: entry.path };
    case 'unmerged':
      return { x: entry.x, y: entry.y, path: entry.path };
  }
}

function parseChunks(chunks: string[]) {
  const parser = new StatusParser();
  for (const chunk of chunks) parser.update(chunk);
  return parser.status;
}

const streamArb = fc.array(entryArb, { maxLength: 8 }).chain((entries) => {
  const stream = entries.map(serialize).join('');
  return fc
    .uniqueArray(fc.nat({ max: Math.max(stream.length, 1) }), { maxLength: 6 })
    .map((cuts) => ({ entries, stream, cuts: [...cuts].sort((a, b) => a - b) }));
});

describe('git status porcelain v2 pipeline (property)', () => {
  it('P1: parses the same entries however the stream is chunked', () => {
    fc.assert(
      fc.property(streamArb, ({ entries, stream, cuts }) => {
        const chunks: string[] = [];
        let from = 0;
        for (const cut of cuts) {
          chunks.push(stream.slice(from, cut));
          from = cut;
        }
        chunks.push(stream.slice(from));
        const parsed = parseChunks(chunks);
        expect(parsed.map(({ headOid: _h, indexOid: _i, ...rest }) => rest)).toEqual(
          entries.map(expected)
        );
      }),
      params
    );
  });

  it('P2: lists every distinct current path as its own entry, prototype names included', () => {
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 8 }), (entries) => {
        const state = buildStatusState(parseChunks([entries.map(serialize).join('')]), 'none');
        if (state.kind !== 'ok') throw new Error('expected ok');
        const currentPaths = new Set(entries.map((entry) => entry.path));
        expect(Object.keys(state.entries).sort()).toEqual([...currentPaths].sort());
        for (const currentPath of currentPaths) {
          expect(Object.prototype.hasOwnProperty.call(state.entries, currentPath)).toBe(true);
          expect(state.entries[currentPath as keyof typeof state.entries]?.path).toBe(currentPath);
        }
      }),
      params
    );
  });
});
