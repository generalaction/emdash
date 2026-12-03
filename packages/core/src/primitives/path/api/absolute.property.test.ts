import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { formatAbsolute, parseAbsolute, parseNativeAbsolute } from './absolute';
import type { HostAbsolutePath, HostPathRoot } from './types';

/*
 * Laws of absolute host paths:
 *
 * 1. For every absolute path p (POSIX, drive or UNC root; any valid segments, including a
 *    backslash inside a POSIX segment) and every format option, parsing the formatted path
 *    with p's path style returns p.
 * 2. For every drive or UNC path p, parseNativeAbsolute(formatAbsolute(p)) returns p with
 *    either separator: native Windows paths are recognised without being told the style.
 *
 * Guards:
 * - f3339f28d3 (#3257) a POSIX segment containing a backslash was joined with backslashes
 *   by formatAbsolute and re-parsed as one segment (law 1).
 * - b28a5fd326 (#3055) native Windows paths (C:\x, \\server\share) reaching a Host boundary
 *   were parsed as POSIX and rejected (law 2).
 */

const specials = fc.constantFrom(' ', '.', '..', '\\', ':', '%', '#', 'é', '\u00a0', '~');

function segment({ allowBackslash }: { allowBackslash: boolean }) {
  return fc
    .string({
      unit: fc.oneof(specials, fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 })),
      minLength: 1,
      maxLength: 8,
    })
    .filter(
      (value) =>
        value !== '.' &&
        value !== '..' &&
        !value.includes('/') &&
        !value.includes('\0') &&
        (allowBackslash || !value.includes('\\'))
    );
}

const posixPath: fc.Arbitrary<HostAbsolutePath> = fc.record({
  root: fc.constant<HostPathRoot>({ kind: 'posix' }),
  segments: fc.array(segment({ allowBackslash: true }), { maxLength: 5 }),
});

const windowsSegment = segment({ allowBackslash: false });

const windowsPath: fc.Arbitrary<HostAbsolutePath> = fc.record({
  root: fc.oneof(
    fc
      .integer({ min: 0x41, max: 0x5a })
      .map((code): HostPathRoot => ({ kind: 'drive', driveLetter: String.fromCharCode(code) })),
    fc
      .tuple(windowsSegment, windowsSegment)
      .map(([server, share]): HostPathRoot => ({ kind: 'unc', server, share }))
  ),
  segments: fc.array(windowsSegment, { maxLength: 5 }),
});

const formatOptions = fc.record({
  separator: fc.constantFrom('/' as const, '\\' as const),
  trailingSlash: fc.constantFrom('strip' as const, 'keep' as const),
});

describe('absolute path properties', () => {
  it('parses every formatted path back to the same path', () => {
    fc.assert(
      fc.property(fc.oneof(posixPath, windowsPath), formatOptions, (path, options) => {
        const style = path.root.kind === 'posix' ? 'posix' : 'win32';
        expect(parseAbsolute(formatAbsolute(path, options), { profile: { style } })).toEqual({
          success: true,
          data: path,
        });
      })
    );
  });

  it('recognises every native Windows path without being told its style', () => {
    fc.assert(
      fc.property(windowsPath, formatOptions, (path, options) => {
        expect(parseNativeAbsolute(formatAbsolute(path, options))).toEqual({
          success: true,
          data: path,
        });
      })
    );
  });
});
