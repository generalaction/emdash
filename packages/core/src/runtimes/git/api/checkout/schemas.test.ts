import { describe, expect, it } from 'vitest';
import { parsePortableRelativePath } from '#primitives/path/api';
import { gitFilePathSchema, gitObjectRefSchema, parseGitFilePath } from './schemas';

const remote = { name: 'origin', url: 'https://example.com/repo.git' };

describe('gitObjectRefSchema', () => {
  it('rejects an empty branch name', () => {
    const result = gitObjectRefSchema.safeParse({
      kind: 'branch',
      branch: { type: 'local', branch: '' },
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues[0]?.message).toBe('Git branch names must not be empty');
  });

  it('accepts a remote branch whose branch name starts with a dash when the full ref is safe', () => {
    expect(
      gitObjectRefSchema.safeParse({
        kind: 'branch',
        branch: { type: 'remote', remote, branch: '-foo' },
      }).success
    ).toBe(true);
  });

  it('rejects a final remote ref that starts with a dash', () => {
    expect(
      gitObjectRefSchema.safeParse({
        kind: 'branch',
        branch: {
          type: 'remote',
          remote: { ...remote, name: '-origin' },
          branch: 'main',
        },
      }).success
    ).toBe(false);
  });

  it('rejects a remote branch with an empty remote name', () => {
    const result = gitObjectRefSchema.safeParse({
      kind: 'branch',
      branch: {
        type: 'remote',
        remote: { ...remote, name: '' },
        branch: 'main',
      },
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues[0]?.message).toBe('Git remote names must not be empty');
  });
});

describe('parseGitFilePath', () => {
  it.each(['\\\\notes.txt', '\\\\\\notes.txt', '\\\\server\\share', '\\\\'])(
    'keeps %j, a file name that starts with backslashes',
    (name) => {
      expect(parseGitFilePath(name)).toEqual({ success: true, data: name });
      expect(gitFilePathSchema.parse(name)).toBe(name);
      // The parsed path is itself a Git file path: it survives another trip over the Wire.
      expect(gitFilePathSchema.parse(gitFilePathSchema.parse(name))).toBe(name);
      // Outside Git the same text stays a UNC path.
      expect(parsePortableRelativePath(name).success).toBe(false);
    }
  );

  it('parses every other path as a portable relative path', () => {
    for (const input of ['src/./a/../index.ts', '\\notes.txt', 'dir/\\\\nested.txt', 'a\\b']) {
      expect(parseGitFilePath(input)).toEqual(parsePortableRelativePath(input));
    }
    expect(parseGitFilePath('dir/\\\\nested.txt')).toEqual({
      success: true,
      data: 'dir/\\\\nested.txt',
    });
  });

  it.each([
    '../secret.txt',
    '\\\\/../../secret.txt',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'C:/Windows/win.ini',
    './C:/Windows/win.ini',
    '\\\\notes\0.txt',
  ])('rejects %j and reports the path as it was given', (input) => {
    expect(parseGitFilePath(input)).toMatchObject({
      success: false,
      error: { type: 'invalid-path', input },
    });
    expect(gitFilePathSchema.safeParse(input).success).toBe(false);
  });

  it('resolves dot segments after leading backslashes inside the checkout', () => {
    expect(parseGitFilePath('\\\\dir/../notes.txt')).toEqual({ success: true, data: 'notes.txt' });
  });

  it('rejects an empty Git file path', () => {
    expect(gitFilePathSchema.safeParse('').success).toBe(false);
    expect(gitFilePathSchema.safeParse('.').success).toBe(false);
  });
});
