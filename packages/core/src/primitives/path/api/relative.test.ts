import { describe, expect, it } from 'vitest';
import {
  joinPortableRelativePath,
  parsePortableRelativePath,
  portableRelativePathBasename,
  portableRelativePathDirname,
  portableRelativePathParts,
  ROOT_RELATIVE_PATH,
} from './index';

describe('portable relative paths', () => {
  it('normalizes dot segments and keeps the root-relative empty path', () => {
    expect(parsePortableRelativePath('')).toEqual({
      success: true,
      data: ROOT_RELATIVE_PATH,
    });
    expect(parsePortableRelativePath('.')).toEqual({
      success: true,
      data: ROOT_RELATIVE_PATH,
    });
    expect(parsePortableRelativePath('src/./components/../index.ts')).toEqual({
      success: true,
      data: 'src/index.ts',
    });
  });

  it('rejects absolute inputs and parent escapes', () => {
    expect(parsePortableRelativePath('/repo/src')).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
    expect(parsePortableRelativePath('C:/repo/src')).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
    expect(parsePortableRelativePath('../repo/src')).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
    expect(parsePortableRelativePath('a/../../b')).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
  });

  it('preserves backslash as a literal portable segment character', () => {
    expect(parsePortableRelativePath('src\\literal/file.ts')).toEqual({
      success: true,
      data: 'src\\literal/file.ts',
    });
  });

  it('accepts a single leading backslash as a literal character', () => {
    expect(parsePortableRelativePath('\\notes.txt')).toEqual({
      success: true,
      data: '\\notes.txt',
    });
  });

  it('rejects two leading backslashes as a UNC path', () => {
    expect(parsePortableRelativePath('\\\\notes.txt')).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
  });

  it.each([
    './C:/Windows/win.ini',
    'a/../C:/Windows/win.ini',
    './/c:/x',
    './C:\\Windows\\win.ini',
    './\\\\server\\share',
    'a/../\\\\server/share',
  ])('rejects %j, whose root prefix appears only once dot segments are resolved', (input) => {
    expect(parsePortableRelativePath(input)).toMatchObject({
      success: false,
      error: { type: 'invalid-path', input },
    });
  });

  it('keeps colons that do not start a rooted path', () => {
    for (const name of [
      'foo/bar:baz.txt',
      'foo:bar',
      'sub/C:file.txt',
      'sub/C:/file.txt',
      '2026-12-29T01:00:00.log',
      'C:relative',
    ]) {
      expect(parsePortableRelativePath(name)).toEqual({ success: true, data: name });
      expect(parsePortableRelativePath(`./${name}`)).toEqual({ success: true, data: name });
    }
  });

  it('supports portable path utilities', () => {
    const parsed = parsePortableRelativePath('src/components/Button.tsx');
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    expect(portableRelativePathParts(parsed.data)).toEqual(['src', 'components', 'Button.tsx']);
    expect(portableRelativePathBasename(parsed.data)).toBe('Button.tsx');
    expect(portableRelativePathDirname(parsed.data)).toBe('src/components');
    expect(joinPortableRelativePath(ROOT_RELATIVE_PATH, 'src', 'index.ts')).toEqual({
      success: true,
      data: 'src/index.ts',
    });
  });
});
