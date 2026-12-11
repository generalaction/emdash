import { POSIX_PATH_PROFILE, WIN32_PATH_PROFILE } from '@emdash/core/primitives/path/api';
import { describe, expect, it } from 'vitest';
import { builtInWorktreeRootFor, normalizeWorktreeRootPath } from './worktree-root';

describe('builtInWorktreeRootFor', () => {
  it('derives the posix built-in root under the home directory', () => {
    expect(builtInWorktreeRootFor('/home/me')).toBe('/home/me/emdash/worktrees');
  });

  it('ignores a trailing separator on the home directory', () => {
    expect(builtInWorktreeRootFor('/home/me/')).toBe('/home/me/emdash/worktrees');
  });

  it('derives the win32 built-in root with backslashes', () => {
    expect(builtInWorktreeRootFor('C:\\Users\\me')).toBe('C:\\Users\\me\\emdash\\worktrees');
  });

  describe('with a project path (issue #3462)', () => {
    const home = '/home/me';

    it.each([
      ['an unrelated repository', '/home/me/code/app'],
      [
        'a repository under ~/emdash that does not contain the root',
        '/home/me/emdash/repositories/app',
      ],
      [
        'a repository inside the built-in root itself',
        '/home/me/emdash/worktrees/app-1234abcd/task',
      ],
      ['a sibling whose name only shares a prefix', '/home/me/emdash2'],
      ['a repository at the fallback root', '/home/me/emdash-worktrees'],
      ['a repository on another root', '/srv/emdash'],
    ])('keeps ~/emdash/worktrees for %s', (_label, projectPath) => {
      expect(builtInWorktreeRootFor(home, POSIX_PATH_PROFILE, projectPath)).toBe(
        '/home/me/emdash/worktrees'
      );
    });

    it.each([
      ['~/emdash', '/home/me/emdash'],
      ['~/emdash with a trailing slash', '/home/me/emdash/'],
      ['~/emdash/worktrees', '/home/me/emdash/worktrees'],
    ])('falls back to ~/emdash-worktrees for a repository at %s', (_label, projectPath) => {
      expect(builtInWorktreeRootFor(home, POSIX_PATH_PROFILE, projectPath)).toBe(
        '/home/me/emdash-worktrees'
      );
    });

    it('falls back for a remote host repository at ~/emdash', () => {
      expect(builtInWorktreeRootFor('/home/dev', POSIX_PATH_PROFILE, '/home/dev/emdash')).toBe(
        '/home/dev/emdash-worktrees'
      );
    });

    it('keeps the primary root when every candidate overlaps the project', () => {
      expect(builtInWorktreeRootFor(home, POSIX_PATH_PROFILE, '/home/me')).toBe(
        '/home/me/emdash/worktrees'
      );
      expect(builtInWorktreeRootFor(home, POSIX_PATH_PROFILE, '/')).toBe(
        '/home/me/emdash/worktrees'
      );
    });

    it('keeps the primary root for an unparseable project path', () => {
      expect(builtInWorktreeRootFor(home, POSIX_PATH_PROFILE, 'relative/emdash')).toBe(
        '/home/me/emdash/worktrees'
      );
      expect(builtInWorktreeRootFor(home, POSIX_PATH_PROFILE, '')).toBe(
        '/home/me/emdash/worktrees'
      );
    });

    it('compares with the host case sensitivity', () => {
      expect(builtInWorktreeRootFor(home, POSIX_PATH_PROFILE, '/home/me/Emdash')).toBe(
        '/home/me/emdash/worktrees'
      );
      const caseInsensitivePosix = {
        ...POSIX_PATH_PROFILE,
        caseSensitivity: 'insensitive' as const,
      };
      expect(builtInWorktreeRootFor('/Users/me', caseInsensitivePosix, '/Users/me/Emdash')).toBe(
        '/Users/me/emdash-worktrees'
      );
    });

    it('falls back for a win32 repository at ~/emdash regardless of case', () => {
      expect(
        builtInWorktreeRootFor('C:\\Users\\me', WIN32_PATH_PROFILE, 'c:\\users\\ME\\Emdash')
      ).toBe('C:\\Users\\me\\emdash-worktrees');
      expect(
        builtInWorktreeRootFor('C:\\Users\\me', WIN32_PATH_PROFILE, 'C:\\Users\\me\\code\\emdash')
      ).toBe('C:\\Users\\me\\emdash\\worktrees');
    });
  });
});

describe('normalizeWorktreeRootPath', () => {
  const home = '/home/me';

  it('accepts an absolute path unchanged', () => {
    expect(normalizeWorktreeRootPath('/srv/worktrees', home)).toBe('/srv/worktrees');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeWorktreeRootPath('  /srv/worktrees  ', home)).toBe('/srv/worktrees');
  });

  it('expands ~ to the home directory', () => {
    expect(normalizeWorktreeRootPath('~', home)).toBe('/home/me');
    expect(normalizeWorktreeRootPath('~/pool', home)).toBe('/home/me/pool');
  });

  it('rejects relative paths', () => {
    expect(normalizeWorktreeRootPath('relative/pool', home)).toBeNull();
    expect(normalizeWorktreeRootPath('./pool', home)).toBeNull();
  });

  it('resolves relative paths against the project path', () => {
    const project = '/home/me/work/app';
    expect(normalizeWorktreeRootPath('.worktrees', home, undefined, project)).toBe(
      '/home/me/work/app/.worktrees'
    );
    expect(normalizeWorktreeRootPath('./.worktrees/', home, undefined, project)).toBe(
      '/home/me/work/app/.worktrees'
    );
    expect(normalizeWorktreeRootPath('../app-worktrees', home, undefined, project)).toBe(
      '/home/me/work/app-worktrees'
    );
  });

  it('resolves relative paths against a windows project path', () => {
    expect(
      normalizeWorktreeRootPath('.worktrees', 'C:\\Users\\me', undefined, 'C:\\work\\app')
    ).toBe('C:\\work\\app\\.worktrees');
  });

  it('does not treat other-dialect absolute paths as relative to the project', () => {
    expect(
      normalizeWorktreeRootPath('C:\\pool', home, POSIX_PATH_PROFILE, '/home/me/work/app')
    ).toBeNull();
    expect(
      normalizeWorktreeRootPath('~other/pool', home, undefined, '/home/me/work/app')
    ).toBeNull();
  });

  it('rejects empty values', () => {
    expect(normalizeWorktreeRootPath('', home)).toBeNull();
    expect(normalizeWorktreeRootPath('   ', home)).toBeNull();
  });

  it('matches node path.normalize for messy posix inputs', () => {
    // Expected values are node's path.posix.normalize output (trailing
    // separator stripped); keep them in sync if normalize semantics change.
    expect(normalizeWorktreeRootPath('/a//b///c/', home)).toBe('/a/b/c');
    expect(normalizeWorktreeRootPath('/a/./b/../c', home)).toBe('/a/c');
    expect(normalizeWorktreeRootPath('/a/b/../../c/d', home)).toBe('/c/d');
    expect(normalizeWorktreeRootPath('/../a', home)).toBeNull();
  });

  it('matches node path.normalize for messy win32 inputs', () => {
    const winHome = 'C:\\Users\\me';
    expect(normalizeWorktreeRootPath('C:\\a\\.\\b\\..\\c', winHome)).toBe('C:\\a\\c');
    expect(normalizeWorktreeRootPath('C:/a//b', winHome)).toBe('C:\\a\\b');
    expect(normalizeWorktreeRootPath('C:\\a\\b\\..\\..\\c', winHome)).toBe('C:\\c');
  });

  it('normalizes UNC roots without collapsing the server prefix', () => {
    expect(normalizeWorktreeRootPath('\\\\server\\share\\pool\\.\\x', 'C:\\Users\\me')).toBe(
      '\\\\server\\share\\pool\\x'
    );
  });

  it('expands ~ using a windows home directory', () => {
    expect(normalizeWorktreeRootPath('~/pool', 'C:\\Users\\me')).toBe('C:\\Users\\me\\pool');
  });

  it('rejects roots written in a different dialect than the owning host', () => {
    expect(normalizeWorktreeRootPath('C:\\pool', '/home/me', POSIX_PATH_PROFILE)).toBeNull();
    expect(normalizeWorktreeRootPath('/srv/pool', 'C:\\Users\\me', WIN32_PATH_PROFILE)).toBeNull();
  });
});
