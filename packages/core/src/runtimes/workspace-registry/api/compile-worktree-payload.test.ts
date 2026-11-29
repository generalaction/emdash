import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import { compileWorktreePayload, deriveWorktreePoolPath } from './compile-worktree-payload';

describe('compileWorktreePayload', () => {
  it.each([
    {
      repoPath: '/Users/test/code/emdash',
      worktreeRoot: '/Users/test/emdash/worktrees',
      branchName: 'feature/compiler',
      legacyPath: '/Users/test/emdash/worktrees/emdash-6190d212/feature-compiler',
    },
    {
      repoPath: '/srv/repos/my repo',
      worktreeRoot: '/srv/worktrees',
      branchName: 'feature/über long branch',
      legacyPath: '/srv/worktrees/my repo-f7826658/feature--ber-long-branch',
    },
    {
      repoPath: '/srv/repos/répo',
      worktreeRoot: '/srv/worktrees',
      branchName: 'feature',
      legacyPath: '/srv/worktrees/répo-8c4df4f6/feature',
    },
    {
      repoPath:
        '/Users/test/code/very-long-repository-name-very-long-repository-name-' +
        'very-long-repository-name-very-long-repository-name-',
      worktreeRoot: '/worktrees',
      branchName: 'feature',
      legacyPath:
        '/worktrees/very-long-repository-name-very-long-repository-name-' +
        'very-long-repository-name-very-long-repository-name--dec769ef/feature',
    },
  ])('matches the legacy path compiler for $branchName', (input) => {
    expect(compileWorktreePayload(input)).toEqual({
      worktreePath: input.legacyPath,
      branchName: input.branchName,
      preservePatterns: [],
    });
  });

  it('uses Windows separators for Windows roots', () => {
    const result = compileWorktreePayload({
      repoPath: String.raw`C:\Users\test\code\emdash`,
      worktreeRoot: String.raw`C:\Users\test\emdash\worktrees`,
      branchName: 'fix/windows/path',
    });

    expect(result.worktreePath).toMatch(
      /^C:\\Users\\test\\emdash\\worktrees\\emdash-[a-f0-9]{8}\\fix-windows-path$/u
    );
  });

  it('copies preserve patterns into the payload', () => {
    const preservePatterns = ['.env', 'local/**'];
    const result = compileWorktreePayload({
      repoPath: '/repo/app',
      worktreeRoot: '/worktrees',
      branchName: 'feature',
      preservePatterns,
    });

    expect(result.preservePatterns).toEqual(preservePatterns);
    expect(result.preservePatterns).not.toBe(preservePatterns);
  });

  it.each([
    ['.', 'branch'],
    ['..', 'branch'],
  ])('keeps special POSIX branch names inside the worktree pool: %s', (branchName, segment) => {
    const result = compileWorktreePayload({
      repoPath: '/repo/app',
      worktreeRoot: '/worktrees',
      branchName,
    });

    expect(result.worktreePath).toMatch(new RegExp(`/${segment.replace('.', '\\.')}$`, 'u'));
  });

  it.each([
    ['.', 'branch'],
    ['..', 'branch'],
    ['CON', '_CON'],
    ['com1.txt', '_com1.txt'],
    ['feature...   ', 'feature'],
    ['feature///windows', 'feature-windows'],
    ['修复-windows', '修复-windows'],
  ])('generates a legal Windows branch segment for %s', (branchName, segment) => {
    const result = compileWorktreePayload({
      repoPath: String.raw`C:\Code\app`,
      worktreeRoot: String.raw`C:\worktrees`,
      branchName,
    });

    expect(result.worktreePath.endsWith(`\\${segment}`)).toBe(true);
  });

  it('uses one Windows pool for casing and separator variants of the same repository', () => {
    const first = compileWorktreePayload({
      repoPath: String.raw`C:\Code\App`,
      worktreeRoot: String.raw`C:\worktrees`,
      branchName: 'one',
    });
    const second = compileWorktreePayload({
      repoPath: 'c:/code/app',
      worktreeRoot: String.raw`C:\worktrees`,
      branchName: 'two',
    });

    expect(first.worktreePath.slice(0, first.worktreePath.lastIndexOf('\\'))).toBe(
      second.worktreePath.slice(0, second.worktreePath.lastIndexOf('\\'))
    );
  });

  it('shortens generated Windows segments below the path budget', () => {
    const result = compileWorktreePayload({
      repoPath: `C:\\Code\\${'repository'.repeat(20)}`,
      worktreeRoot: String.raw`C:\worktrees`,
      branchName: 'feature-'.repeat(30),
    });

    expect(result.worktreePath.length).toBeLessThanOrEqual(220);
    expect(result.worktreePath).toMatch(/-[a-f0-9]{8}\\.*-[a-f0-9]{8}$/u);
  });

  it('reports how to fix a Windows root that leaves no generated-path budget', () => {
    expect(() =>
      compileWorktreePayload({
        repoPath: String.raw`C:\Code\app`,
        worktreeRoot: `C:\\${'deep\\'.repeat(60)}`,
        branchName: 'feature',
      })
    ).toThrow(/shorter worktree root or enable Git core\.longpaths/u);
  });

  it.each([
    ['/worktrees/', '/repo/app', 'feature/login', '/worktrees/app-3ade6598/feature-login'],
    // The POSIX pool hash covers the repository path as given, trailing slash included.
    ['/worktrees///', '/repo/app/', 'feature/login', '/worktrees/app-e6c82f3b/feature-login'],
    ['/', '/repo/app', 'feature', '/app-3ade6598/feature'],
    ['//', '/repo/app', 'feature', '/app-3ade6598/feature'],
    [
      String.raw`C:\worktrees\\`,
      String.raw`C:\Code\app`,
      'feature',
      String.raw`C:\worktrees\app-c7f5080a\feature`,
    ],
    [
      String.raw`C:\worktrees/\/`,
      String.raw`C:\Code\app`,
      'feature',
      String.raw`C:\worktrees\app-c7f5080a\feature`,
    ],
    [
      String.raw`C:\worktrees`,
      String.raw`C:\Code\app`,
      'fix: crash. . .',
      String.raw`C:\worktrees\app-c7f5080a\fix- crash`,
    ],
    [
      String.raw`C:\worktrees`,
      String.raw`C:\Code\app`,
      'v1.2.',
      String.raw`C:\worktrees\app-c7f5080a\v1.2`,
    ],
    [
      String.raw`C:\worktrees`,
      String.raw`C:\Code\app`,
      'a - - b',
      String.raw`C:\worktrees\app-c7f5080a\a - - b`,
    ],
    [
      String.raw`C:\worktrees`,
      String.raw`C:\Code\my app. .`,
      'feature',
      String.raw`C:\worktrees\my app-373599fd\feature`,
    ],
    [
      String.raw`C:\worktrees`,
      String.raw`C:\Code\app`,
      `${'a'.repeat(54)} . . . . . b${'c'.repeat(10)}`,
      String.raw`C:\worktrees\app-c7f5080a` + `\\${'a'.repeat(54)}-0920e0b7`,
    ],
  ])('joins root %j, repository %j and branch %j', (worktreeRoot, repoPath, branchName, path) => {
    expect(compileWorktreePayload({ worktreeRoot, repoPath, branchName }).worktreePath).toBe(path);
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it.each([
    [
      'a POSIX root with a long slash run',
      (size: number) =>
        compileWorktreePayload({
          repoPath: '/repo/app',
          worktreeRoot: `/a${'/'.repeat(size)}b`,
          branchName: 'feature',
        }).worktreePath,
    ],
    [
      'a Windows root with a long backslash run',
      (size: number) => {
        try {
          return compileWorktreePayload({
            repoPath: String.raw`C:\Code\app`,
            worktreeRoot: `C:\\a${'\\'.repeat(size)}b`,
            branchName: 'feature',
          }).worktreePath;
        } catch (error) {
          // A deep Windows root exceeds the path budget; the error is raised after joining.
          return error;
        }
      },
    ],
    [
      'a Windows branch with a long space and dot run',
      (size: number) =>
        compileWorktreePayload({
          repoPath: String.raw`C:\Code\app`,
          worktreeRoot: String.raw`C:\worktrees`,
          branchName: `a${' .'.repeat(size / 2)}b`,
        }).worktreePath,
    ],
    [
      'a Windows repository name with a long space run',
      (size: number) =>
        deriveWorktreePoolPath({
          repoPath: `C:\\Code\\a${' '.repeat(size)}b`,
          worktreeRoot: String.raw`C:\worktrees`,
        }),
    ],
  ])(
    'compiles %s in linear time',
    (_name, compile) => {
      const growth = measureGrowth(compile, { size: 1_000 });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );

  it('keeps the results for long runs', () => {
    expect(
      compileWorktreePayload({
        repoPath: '/repo/app',
        worktreeRoot: `/a${'/'.repeat(1_000)}b`,
        branchName: 'feature',
      }).worktreePath
    ).toBe(`/a${'/'.repeat(1_000)}b/app-3ade6598/feature`);
    // The shortened prefix is `a` plus spaces and dots, which Windows trimming removes.
    expect(
      compileWorktreePayload({
        repoPath: String.raw`C:\Code\app`,
        worktreeRoot: String.raw`C:\worktrees`,
        branchName: `a${' .'.repeat(500)}b`,
      }).worktreePath
    ).toMatch(/^C:\\worktrees\\app-c7f5080a\\a-[a-f0-9]{8}$/u);
    expect(
      deriveWorktreePoolPath({
        repoPath: `C:\\Code\\a${' '.repeat(1_000)}b`,
        worktreeRoot: String.raw`C:\worktrees`,
      })
    ).toMatch(/^C:\\worktrees\\a-[a-f0-9]{8}-[a-f0-9]{8}$/u);
  });
});
