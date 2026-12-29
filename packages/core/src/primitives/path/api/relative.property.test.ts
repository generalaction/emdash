import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parsePortableRelativePath } from './relative';

/*
 * Laws of portable relative paths, for any mix of dot segments, empty segments, drive and UNC
 * prefixes, colons and backslashes:
 *
 * 1. An accepted path is a fixed point: parsing it again returns it unchanged.
 * 2. An accepted path has no POSIX, drive or UNC root.
 * 3. Segments with no dot segment and no root prefix are kept as they are, whatever redundant
 *    `./`, `a/../` or `//` surrounds them.
 *
 * Laws 1 and 2 guard against checking for a root only before dot segments are resolved, which
 * accepted `./C:/x` as `C:/x`.
 */

const segment = fc.oneof(
  fc.constantFrom('.', '..', '', 'a', 'C:', 'd:', 'C:x', 'C:\\x', '\\\\server', '\\', 'a:b'),
  fc.string({ unit: fc.constantFrom('.', ':', '\\', 'C', 'é', ' '), maxLength: 4 })
);
const input = fc.array(segment, { maxLength: 6 }).map((segments) => segments.join('/'));

const plainSegment = fc.constantFrom('src', 'file.ts', 'bar:baz.txt', '12:30:00.log', 'é', '..a');
const redundant = fc.constantFrom('', './', 'a/../', './/', 'a/b/../../');

describe('portable relative path properties', () => {
  it('accepts only paths that parse to themselves and have no root', () => {
    fc.assert(
      fc.property(input, (value) => {
        const parsed = parsePortableRelativePath(value);
        if (!parsed.success) return;
        expect(parsePortableRelativePath(parsed.data)).toEqual(parsed);
        expect(parsed.data).not.toMatch(/^(?:\/|\\\\|[A-Za-z]:[/\\])/u);
      })
    );
  });

  it('keeps plain segments and drops redundant ones', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(redundant, plainSegment), { maxLength: 5 }), (parts) => {
        const spelled = parts.map(([prefix, name]) => `${prefix}${name}`).join('/');
        expect(parsePortableRelativePath(spelled.replace(/^\/+/u, ''))).toEqual({
          success: true,
          data: parts.map(([, name]) => name).join('/'),
        });
      })
    );
  });
});
