/**
 * Property: the first-message capture reads typed keys like a line editor, whatever chunks they
 * arrive in.
 *
 * For every sequence of keys from {printable text, Enter as CR, LF or CRLF, Backspace, Delete,
 * Ctrl+U, Ctrl+A/E, Ctrl+B/F, arrows, Home/End (CSI and SS3), focus reports, OSC title replies},
 * split into chunks at any points:
 *   (model)    `SubmittedInputBuffer` returns exactly the non-empty trimmed lines a reference
 *              line editor submits, in order;
 *   (chunking) the result does not depend on how the stream is split;
 *   (capture)  `TerminalInputBuffer` captures the last real line submitted before the agent turns
 *              busy, even when Enter arrives as CRLF.
 *
 * Guards:
 *   0b6ac5954f  (#1340) the submitted text was lost when Enter arrived as CRLF: the LF's empty
 *               line replaced it (reintroduced by hand: empty lines count as submissions)
 *   bbe985987d  (#1687) Ctrl+U did not clear the line being typed (reintroduced by hand)
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SubmittedInputBuffer, TerminalInputBuffer } from './pty-input-buffer';

type Key =
  | { kind: 'text'; text: string }
  | { kind: 'enter'; seq: '\r' | '\n' | '\r\n' }
  | { kind: 'backspace' | 'delete' | 'kill' | 'home' | 'end' | 'left' | 'right' }
  | { kind: 'noise'; seq: string };

const ENCODINGS: Record<string, string[]> = {
  backspace: ['\x7f', '\b'],
  delete: ['\x1b[3~', '\x04'],
  kill: ['\x15'],
  home: ['\x01', '\x1b[H', '\x1bOH', '\x1b[1~'],
  end: ['\x05', '\x1b[F', '\x1bOF', '\x1b[4~'],
  left: ['\x02', '\x1b[D', '\x1bOD'],
  right: ['\x06', '\x1b[C', '\x1bOC'],
};

const key: fc.Arbitrary<Key> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.stringMatching(/^[a-z ]{1,4}$/).map((text) => ({ kind: 'text' as const, text })),
  },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom('\r', '\n', '\r\n')
      .map((seq) => ({ kind: 'enter' as const, seq: seq as '\r' })),
  },
  {
    weight: 3,
    arbitrary: fc
      .constantFrom('backspace', 'delete', 'kill', 'home', 'end', 'left', 'right')
      .map((kind) => ({ kind }) as Key),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom('\x1b[I', '\x1b[O', '\x1b]0;t\x07')
      .map((seq) => ({ kind: 'noise' as const, seq })),
  }
);

/** Reference line editor over the abstract keys. */
function model(keys: readonly Key[]): string[] {
  let line = '';
  let cursor = 0;
  const out: string[] = [];
  const submit = () => {
    const message = line.trim();
    if (message) out.push(message);
    line = '';
    cursor = 0;
  };
  for (const k of keys) {
    switch (k.kind) {
      case 'text':
        line = line.slice(0, cursor) + k.text + line.slice(cursor);
        cursor += k.text.length;
        break;
      case 'enter':
        for (let i = 0; i < k.seq.length; i += 1) submit();
        break;
      case 'backspace':
        if (cursor > 0) {
          line = line.slice(0, cursor - 1) + line.slice(cursor);
          cursor -= 1;
        }
        break;
      case 'delete':
        if (cursor < line.length) line = line.slice(0, cursor) + line.slice(cursor + 1);
        break;
      case 'kill':
        line = '';
        cursor = 0;
        break;
      case 'home':
        cursor = 0;
        break;
      case 'end':
        cursor = line.length;
        break;
      case 'left':
        cursor = Math.max(0, cursor - 1);
        break;
      case 'right':
        cursor = Math.min(line.length, cursor + 1);
        break;
      case 'noise':
        break;
    }
  }
  return out;
}

function encode(keys: readonly Key[], pick: readonly number[]): string {
  return keys
    .map((k, i) => {
      if (k.kind === 'text') return k.text;
      if (k.kind === 'enter' || k.kind === 'noise') return k.seq;
      const options = ENCODINGS[k.kind]!;
      return options[(pick[i] ?? 0) % options.length]!;
    })
    .join('');
}

function split(s: string, cuts: readonly number[]): string[] {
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

const keys = fc.array(key, { maxLength: 25 });
const picks = fc.array(fc.nat(), { maxLength: 25 });
const cuts = fc.array(fc.nat(), { maxLength: 6 });

describe('SubmittedInputBuffer (property)', () => {
  it('submits what a line editor would, for any chunking', () => {
    fc.assert(
      fc.property(keys, picks, cuts, (ks, pick, cut) => {
        const buffer = new SubmittedInputBuffer();
        const submitted = split(encode(ks, pick), cut).flatMap((chunk) => buffer.feed(chunk));
        expect(submitted).toEqual(model(ks));
      })
    );
  });

  it('captures the last real line typed before the agent turns busy, also after CRLF', () => {
    fc.assert(
      fc.property(
        keys,
        fc.stringMatching(/^[a-z]{3,8} [a-z]{3,8}$/),
        fc.constantFrom('\r', '\r\n'),
        picks,
        (prefix, message, enter, pick) => {
          const captured: string[] = [];
          const buffer = new TerminalInputBuffer((m) => captured.push(m));
          buffer.feed(encode(prefix, pick) + '\x15' + message + enter);
          buffer.confirmSubmit();
          expect(captured).toEqual([message]);
        }
      )
    );
  });
});
