/**
 * Property: a file drop reaches the terminal as one bracketed paste with its separator inside.
 *
 * For every non-empty list of paths and every platform:
 *   - the injection starts with the paste-start marker and ends with the paste-end marker:
 *     nothing follows it in the same write;
 *   - the pasted text ends with the separator, so a second drop does not join the first.
 *
 * Guards:
 *   b3d66b6002  (PR #3226) the separator followed the paste-end marker; Claude Code then kept
 *               only that byte and dropped the pasted path
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildTerminalImageInjection } from './terminal-image-paths';

const START = '\x1b[200~';
const END = '\x1b[201~';

const path = fc.string({ minLength: 1, maxLength: 40 }).filter((p) => !p.includes('\x1b'));
const platform = fc.constantFrom('darwin' as const, 'linux' as const, 'win32' as const);

describe('buildTerminalImageInjection (property)', () => {
  it('ends the write with the paste-end marker and keeps the separator inside the paste', () => {
    fc.assert(
      fc.property(fc.array(path, { minLength: 1, maxLength: 4 }), platform, (paths, p) => {
        const out = buildTerminalImageInjection(paths, p);
        expect(out.startsWith(START)).toBe(true);
        expect(out.endsWith(END)).toBe(true);
        const pasted = out.slice(START.length, out.length - END.length);
        expect(pasted.endsWith(' ')).toBe(true);
      })
    );
  });
});
