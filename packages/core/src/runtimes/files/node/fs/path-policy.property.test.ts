import path from 'node:path';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

/*
 * Laws of workspace-relative entry paths, on POSIX and Windows path semantics alike, for any mix
 * of dot segments, drive and UNC prefixes, colons and backslashes:
 *
 * 1. An accepted path is a fixed point: normalizing it again returns it unchanged.
 * 2. An accepted path has no drive prefix, and names exactly the entry it resolves to: the
 *    resolved absolute path, relative to the root, spells the same segments.
 *
 * They guard against checking for a drive prefix only before dot segments are resolved, which
 * accepted `./C:x` as `C:x`, and against resolving each segment as a path of its own. Windows
 * reads a segment `C:x` as drive-relative, so `./C:x` and `sub/C:x` named `x` and `sub/x`.
 */

const segment = fc.oneof(
  fc.constantFrom('.', '..', '', 'a', 'C:', 'd:', 'C:x', 'C:\\x', '\\\\server', 'a:b'),
  fc.string({ unit: fc.constantFrom('.', ':', '\\', 'C', 'é'), maxLength: 4 })
);
const input = fc.array(segment, { maxLength: 6 }).map((segments) => segments.join('/'));

describe.each([
  { style: 'posix', native: path.posix, root: '/work/root' },
  { style: 'win32', native: path.win32, root: 'C:\\work\\root' },
])('path policy properties ($style)', ({ native, root }) => {
  it('accepts only paths that normalize to themselves and name the entry they resolve to', async () => {
    vi.resetModules();
    vi.doMock('node:path', () => ({ ...native, default: native }));
    try {
      const { RootPathPolicy, normalizeRelativePath } = await import('./path-policy');
      const policy = new RootPathPolicy(root);
      fc.assert(
        fc.property(input, (value) => {
          const normalized = normalizeRelativePath(value);
          if (!normalized.success) {
            expect(normalized.error).toMatchObject({ type: 'invalid-path', path: value });
            return;
          }
          expect(normalizeRelativePath(normalized.data)).toEqual(normalized);
          expect(normalized.data).not.toMatch(/^[A-Za-z]:/u);
          const resolved = policy.resolveEntry(value);
          if (!resolved.success) throw new Error(resolved.error.type);
          expect(native.relative(root, resolved.data.absolutePath)).toBe(
            normalized.data.replaceAll('/', native.sep)
          );
        })
      );
    } finally {
      vi.doUnmock('node:path');
      vi.resetModules();
    }
  });
});
