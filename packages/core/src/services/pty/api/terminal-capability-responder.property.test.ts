/**
 * Property: the tmux capability responder answers device-attribute queries on the host, once
 * each, whatever chunks the output arrives in.
 *
 *   (chunking) for every output stream s and every split of s into chunks, the concatenated
 *              output (plus `finish()`) and the replies are the same as for s in one chunk;
 *   (answer)   for every stream of plain text, SGR sequences and DA1/DA2 queries, each query is
 *              answered exactly once with the matching reply and removed from the output, and
 *              everything else passes through unchanged.
 *
 * Guards:
 *   0866836a3e  (PR #3211) DA queries from agents inside tmux went unanswered on the host (they
 *               waited on the renderer, which may not be attached); reintroduced by hand as a
 *               responder that never replies, and as one that drops a query split across chunks
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { TerminalCapabilityResponder } from './terminal-capability-responder';

const DA1 = ['\x1b[c', '\x1b[0c', '\x9bc'];
const DA2 = ['\x1b[>c', '\x1b[>0c', '\x1b[>0;1c'];
const OTHER = [
  '\x1b[31m',
  '\x1b[0m',
  '\x1b[2J',
  '\x1b]0;title\x07',
  '\x1bP+q\x1b\\',
  '\x18',
  '\x1b7',
];
const text = fc.stringMatching(/^[a-z \n]{1,5}$/);

type Token = { kind: 'text' | 'other' | 'da1' | 'da2'; value: string };
const token: fc.Arbitrary<Token> = fc.oneof(
  text.map((value) => ({ kind: 'text' as const, value })),
  fc.constantFrom(...OTHER).map((value) => ({ kind: 'other' as const, value })),
  fc.constantFrom(...DA1).map((value) => ({ kind: 'da1' as const, value })),
  fc.constantFrom(...DA2).map((value) => ({ kind: 'da2' as const, value }))
);

function run(chunks: string[]): { output: string; replies: string[] } {
  const replies: string[] = [];
  const responder = new TerminalCapabilityResponder((r) => replies.push(r));
  let output = '';
  for (const chunk of chunks) output += responder.push(chunk);
  output += responder.finish();
  return { output, replies };
}

function split(s: string, cuts: number[]): string[] {
  const points = [...new Set(cuts.map((c) => c % (s.length + 1)))].sort((a, b) => a - b);
  const chunks: string[] = [];
  let last = 0;
  for (const p of points) {
    chunks.push(s.slice(last, p));
    last = p;
  }
  chunks.push(s.slice(last));
  return chunks;
}

describe('TerminalCapabilityResponder (property)', () => {
  it('is independent of how the output is chunked', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            token.map((t) => t.value),
            fc.string({ maxLength: 4 })
          ),
          {
            maxLength: 12,
          }
        ),
        fc.array(fc.nat(), { maxLength: 8 }),
        (parts, cuts) => {
          const s = parts.join('');
          expect(run(split(s, cuts))).toEqual(run([s]));
        }
      )
    );
  });

  it('answers each DA query once and passes everything else through', () => {
    fc.assert(
      fc.property(
        fc.array(token, { maxLength: 12 }),
        fc.array(fc.nat(), { maxLength: 8 }),
        (tokens, cuts) => {
          const s = tokens.map((t) => t.value).join('');
          const { output, replies } = run(split(s, cuts));
          const expectedReplies = tokens
            .filter((t) => t.kind === 'da1' || t.kind === 'da2')
            .map((t) => (t.kind === 'da1' ? '\x1b[?1;2c' : '\x1b[>0;276;0c'));
          expect(replies).toEqual(expectedReplies);
          expect(output).toBe(
            tokens
              .filter((t) => t.kind !== 'da1' && t.kind !== 'da2')
              .map((t) => t.value)
              .join('')
          );
        }
      )
    );
  });
});
