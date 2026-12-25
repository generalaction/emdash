import { describe, expect, it } from 'vitest';
import {
  absoluteBasename,
  absoluteDirname,
  containsAbsolute,
  formatAbsolute,
  isWindowsAbsolute,
  joinAbsolute,
  parseAbsolute,
  parseNativeAbsolute,
  relativeSegmentsFromAbsolute,
} from './index';

describe('isWindowsAbsolute', () => {
  it.each([
    ['C:\\repo', true],
    ['c:/repo', true],
    ['C:\\', true],
    ['C:', false],
    ['C:repo', false],
    ['CC:\\repo', false],
    ['repo\\C:\\file', false],
  ])('drive letter: %j is %s', (input, expected) => {
    expect(isWindowsAbsolute(input)).toBe(expected);
  });

  it.each([
    ['\\\\server\\share', true],
    ['//server/share', true],
    ['\\\\server/share\\dir', true],
    ['\\\\server', false],
    ['\\\\server\\', false],
    ['\\server\\share', false],
    ['/server/share', false],
  ])('UNC: %j is %s', (input, expected) => {
    expect(isWindowsAbsolute(input)).toBe(expected);
  });
});

describe('absolute paths', () => {
  it('parses and formats POSIX paths without treating backslash as a separator', () => {
    const parsed = parseAbsolute('/repo/src\\literal/./index.ts', {
      profile: { style: 'posix' },
    });

    expect(parsed).toMatchObject({
      success: true,
      data: {
        root: { kind: 'posix' },
        segments: ['repo', 'src\\literal', 'index.ts'],
      },
    });
    if (!parsed.success) return;
    expect(formatAbsolute(parsed.data)).toBe('/repo/src\\literal/index.ts');
  });

  it('keeps POSIX segments separated by "/" when a backslash separator is requested', () => {
    const parsed = parseAbsolute('/repo/src\\literal/index.ts', {
      profile: { style: 'posix' },
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    // The backslash belongs to the filename here, so joining on it would make
    // `src\\literal` indistinguishable from two separate segments.
    const formatted = formatAbsolute(parsed.data, { separator: '\\' });
    expect(formatted).toBe('/repo/src\\literal/index.ts');

    expect(parseAbsolute(formatted, { profile: { style: 'posix' } })).toMatchObject({
      success: true,
      data: { segments: ['repo', 'src\\literal', 'index.ts'] },
    });
  });

  it('parses and formats Windows drive paths with explicit semantics', () => {
    const parsed = parseAbsolute('c:\\Users\\David\\repo\\file.ts', {
      profile: { style: 'win32' },
    });

    expect(parsed).toMatchObject({
      success: true,
      data: {
        root: { kind: 'drive', driveLetter: 'C' },
        segments: ['Users', 'David', 'repo', 'file.ts'],
      },
    });
    if (!parsed.success) return;
    expect(formatAbsolute(parsed.data)).toBe('C:/Users/David/repo/file.ts');
    expect(formatAbsolute(parsed.data, { separator: '\\' })).toBe(
      'C:\\Users\\David\\repo\\file.ts'
    );
  });

  it('parses and formats UNC paths under Windows semantics', () => {
    const parsed = parseAbsolute('\\\\server\\share\\dir\\file.ts', {
      profile: { style: 'win32' },
    });

    expect(parsed).toMatchObject({
      success: true,
      data: {
        root: { kind: 'unc', server: 'server', share: 'share' },
        segments: ['dir', 'file.ts'],
      },
    });
    if (!parsed.success) return;
    expect(formatAbsolute(parsed.data)).toBe('//server/share/dir/file.ts');
  });

  it.each([
    [
      'C:\\Users\\David\\repo\\file.ts',
      {
        root: { kind: 'drive', driveLetter: 'C' },
        segments: ['Users', 'David', 'repo', 'file.ts'],
      },
    ],
    [
      '\\\\server\\share\\dir\\file.ts',
      {
        root: { kind: 'unc', server: 'server', share: 'share' },
        segments: ['dir', 'file.ts'],
      },
    ],
    [
      '/repo/src\\literal/index.ts',
      { root: { kind: 'posix' }, segments: ['repo', 'src\\literal', 'index.ts'] },
    ],
  ])('parses native Host path %s using its root syntax', (input, expected) => {
    expect(parseNativeAbsolute(input)).toEqual({ success: true, data: expected });
  });

  it('rejects incompatible absolute path styles', () => {
    expect(parseAbsolute('C:/repo', { profile: { style: 'posix' } })).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
    expect(parseAbsolute('/repo', { profile: { style: 'win32' } })).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
    expect(parseAbsolute('C:', { profile: { style: 'win32' } })).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
  });

  it('normalizes relative segments but rejects root escapes and null bytes', () => {
    expect(parseAbsolute('/repo/../other', { profile: { style: 'posix' } })).toMatchObject({
      success: true,
      data: { segments: ['other'] },
    });
    expect(parseAbsolute('/repo/../../etc', { profile: { style: 'posix' } })).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
    expect(parseAbsolute('/repo/\0bad', { profile: { style: 'posix' } })).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
  });

  it('performs segment-boundary lexical containment', () => {
    const root = parseAbsolute('/repo', { profile: { style: 'posix' } });
    const child = parseAbsolute('/repo/src/index.ts', { profile: { style: 'posix' } });
    const sibling = parseAbsolute('/repo2/src/index.ts', { profile: { style: 'posix' } });
    expect(root.success && child.success && containsAbsolute(root.data, child.data)).toBe(true);
    expect(root.success && sibling.success && containsAbsolute(root.data, sibling.data)).toBe(
      false
    );
  });

  it('uses Windows identity semantics for equality, containment, and relative paths', () => {
    const root = parseNativeAbsolute('C:\\Repo');
    const child = parseNativeAbsolute('c:\\repo\\Src\\index.ts');
    expect(root.success && child.success && containsAbsolute(root.data, child.data)).toBe(true);
    if (!root.success || !child.success) return;
    expect(relativeSegmentsFromAbsolute(root.data, child.data)).toEqual({
      success: true,
      data: ['Src', 'index.ts'],
    });

    const uncRoot = parseNativeAbsolute('\\\\Server\\Share\\Repo');
    const uncChild = parseNativeAbsolute('\\\\server\\share\\repo\\file.ts');
    expect(
      uncRoot.success && uncChild.success && containsAbsolute(uncRoot.data, uncChild.data)
    ).toBe(true);
  });

  it('keeps POSIX containment case-sensitive', () => {
    const root = parseNativeAbsolute('/Repo');
    const child = parseNativeAbsolute('/repo/file.ts');
    expect(root.success && child.success && containsAbsolute(root.data, child.data)).toBe(false);
  });

  it('joins, finds parents, and relativizes paths', () => {
    const root = parseAbsolute('/repo', { profile: { style: 'posix' } });
    expect(root.success).toBe(true);
    if (!root.success) return;

    const joined = joinAbsolute(root.data, 'src', 'index.ts');
    expect(joined).toMatchObject({
      success: true,
      data: { segments: ['repo', 'src', 'index.ts'] },
    });
    if (!joined.success) return;

    expect(absoluteBasename(joined.data)).toBe('index.ts');
    expect(absoluteDirname(joined.data)).toMatchObject({
      root: { kind: 'posix' },
      segments: ['repo', 'src'],
    });
    expect(relativeSegmentsFromAbsolute(root.data, joined.data)).toEqual({
      success: true,
      data: ['src', 'index.ts'],
    });
  });

  it('preserves POSIX backslashes when joining tokenized path segments', () => {
    const root = parseAbsolute('/repo', { profile: { style: 'posix' } });
    expect(root.success).toBe(true);
    if (!root.success) return;

    expect(joinAbsolute(root.data, 'literal\\name')).toMatchObject({
      success: true,
      data: { segments: ['repo', 'literal\\name'] },
    });
  });

  it('rejects dot segments as UNC server or share names', () => {
    for (const input of ['\\\\.\\share\\file', '\\\\server\\.\\file', '\\\\..\\share\\file']) {
      expect(parseAbsolute(input, { profile: { style: 'win32' } })).toMatchObject({
        success: false,
        error: { type: 'invalid-path' },
      });
    }
    expect(parseNativeAbsolute('\\\\.\\pipe\\test')).toMatchObject({
      success: false,
      error: { type: 'invalid-path' },
    });
  });
});
