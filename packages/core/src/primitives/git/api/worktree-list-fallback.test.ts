import { describe, expect, it } from 'vitest';
import {
  GitWorktreeListParseError,
  isGitWorktreeListZUnsupported,
  listGitWorktrees,
  parseGitWorktreeListNewline,
} from './worktree-list';

const UNKNOWN_Z =
  "error: unknown switch `z'\nusage: git worktree list [-v | --porcelain]\n\n    -v, --verbose         show extended annotations and reasons, if available\n";

/** Mirrors the fields of the exec service's `ExecError` that the detection reads. */
class FakeExecError extends Error {
  constructor(
    readonly exitCode: number | null,
    readonly stderr: string
  ) {
    super(`git failed (exit ${exitCode ?? 'unknown'}): ${stderr}`);
  }
}

describe('parseGitWorktreeListNewline', () => {
  it('returns no entries for empty output', () => {
    expect(parseGitWorktreeListNewline('')).toEqual([]);
  });

  it('parses main and linked worktrees in Git order', () => {
    const stdout = [
      'worktree /repo',
      'HEAD 1111',
      'branch refs/heads/main',
      '',
      'worktree /repo-wt/feature',
      'HEAD 2222',
      'branch refs/heads/feature/one',
      '',
      '',
    ].join('\n');

    expect(parseGitWorktreeListNewline(stdout)).toEqual([
      {
        path: '/repo',
        head: '1111',
        branch: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        lockedReason: null,
        prunable: false,
        prunableReason: null,
      },
      {
        path: '/repo-wt/feature',
        head: '2222',
        branch: 'refs/heads/feature/one',
        detached: false,
        bare: false,
        locked: false,
        lockedReason: null,
        prunable: false,
        prunableReason: null,
      },
    ]);
  });

  it('parses a detached worktree', () => {
    expect(parseGitWorktreeListNewline('worktree /wt\nHEAD 3333\ndetached\n\n')).toEqual([
      expect.objectContaining({ path: '/wt', head: '3333', branch: null, detached: true }),
    ]);
  });

  it('parses a bare repository entry', () => {
    expect(parseGitWorktreeListNewline('worktree /srv/repo.git\nbare\n\n')).toEqual([
      expect.objectContaining({ path: '/srv/repo.git', head: null, branch: null, bare: true }),
    ]);
  });

  it('parses locked worktrees with and without a reason', () => {
    const stdout = [
      'worktree /a',
      'HEAD 1',
      'locked',
      '',
      'worktree /b',
      'HEAD 2',
      'locked offline drive',
      '',
    ].join('\n');

    expect(parseGitWorktreeListNewline(stdout)).toEqual([
      expect.objectContaining({ path: '/a', locked: true, lockedReason: null }),
      expect.objectContaining({ path: '/b', locked: true, lockedReason: 'offline drive' }),
    ]);
  });

  it('parses prunable worktrees with and without a reason', () => {
    const stdout = [
      'worktree /a',
      'HEAD 1',
      'prunable',
      '',
      'worktree /b',
      'HEAD 2',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n');

    expect(parseGitWorktreeListNewline(stdout)).toEqual([
      expect.objectContaining({ path: '/a', prunable: true, prunableReason: null }),
      expect.objectContaining({
        path: '/b',
        prunable: true,
        prunableReason: 'gitdir file points to non-existent location',
      }),
    ]);
  });

  it('keeps a path with spaces whole', () => {
    expect(
      parseGitWorktreeListNewline('worktree /repo wt/feature with spaces\nHEAD 1\n\n')
    ).toEqual([expect.objectContaining({ path: '/repo wt/feature with spaces' })]);
  });

  it('is lenient: no trailing blank line, CRLF, a missing separator, unknown lines', () => {
    const stdout = 'worktree /a\r\nHEAD 1\r\nfuture-field x\r\nworktree /b\nHEAD 2';

    expect(parseGitWorktreeListNewline(stdout)).toEqual([
      expect.objectContaining({ path: '/a', head: '1' }),
      expect.objectContaining({ path: '/b', head: '2' }),
    ]);
  });
});

describe('isGitWorktreeListZUnsupported', () => {
  it('matches exit 129 with the unknown switch diagnostic', () => {
    expect(isGitWorktreeListZUnsupported({ exitCode: 129, stderr: UNKNOWN_Z })).toBe(true);
    expect(
      isGitWorktreeListZUnsupported({ exitCode: 129, stderr: "error: unknown option `z'" })
    ).toBe(true);
  });

  it.each([
    { name: 'a different exit code', exitCode: 128, stderr: UNKNOWN_Z },
    { name: 'a null exit code (killed or timed out)', exitCode: null, stderr: UNKNOWN_Z },
    { name: 'a different unknown switch', exitCode: 129, stderr: "error: unknown switch `q'" },
    { name: 'a usage error without the diagnostic', exitCode: 129, stderr: 'usage: git worktree' },
    {
      name: 'a missing repository',
      exitCode: 128,
      stderr: 'fatal: not a git repository (or any of the parent directories): .git',
    },
  ])('rejects $name', ({ exitCode, stderr }) => {
    expect(isGitWorktreeListZUnsupported({ exitCode, stderr })).toBe(false);
  });
});

describe('listGitWorktrees', () => {
  function makeExec(handler: (args: string[]) => Promise<{ stdout: string }>): {
    exec: Parameters<typeof listGitWorktrees>[0];
    calls: string[][];
  } {
    const calls: string[][] = [];
    return {
      calls,
      exec: {
        exec: async (args) => {
          calls.push(args);
          return await handler(args);
        },
      },
    };
  }

  it('uses -z when git supports it', async () => {
    const { exec, calls } = makeExec(async () => ({
      stdout: 'worktree /repo\0HEAD 1\0branch refs/heads/main\0\0',
    }));

    await expect(listGitWorktrees(exec)).resolves.toEqual([
      expect.objectContaining({ path: '/repo', branch: 'refs/heads/main' }),
    ]);
    expect(calls).toEqual([['worktree', 'list', '--porcelain', '-z']]);
  });

  it('retries once without -z and parses the newline format when -z is unknown', async () => {
    const { exec, calls } = makeExec(async (args) => {
      if (args.includes('-z')) throw new FakeExecError(129, UNKNOWN_Z);
      return { stdout: 'worktree /repo\nHEAD 1\nbranch refs/heads/main\n\n' };
    });

    await expect(listGitWorktrees(exec, { timeoutMs: 5_000 })).resolves.toEqual([
      expect.objectContaining({ path: '/repo', branch: 'refs/heads/main' }),
    ]);
    expect(calls).toEqual([
      ['worktree', 'list', '--porcelain', '-z'],
      ['worktree', 'list', '--porcelain'],
    ]);
  });

  it('forwards exec options to both attempts', async () => {
    const seen: Array<{ timeoutMs?: number } | undefined> = [];
    const exec: Parameters<typeof listGitWorktrees>[0] = {
      exec: async (args, options) => {
        seen.push(options);
        if (args.includes('-z')) throw new FakeExecError(129, UNKNOWN_Z);
        return { stdout: '' };
      },
    };

    await listGitWorktrees(exec, { timeoutMs: 7 });

    expect(seen).toEqual([{ timeoutMs: 7 }, { timeoutMs: 7 }]);
  });

  it.each([
    {
      name: 'a missing repository',
      error: new FakeExecError(
        128,
        'fatal: not a git repository (or any of the parent directories): .git'
      ),
    },
    { name: 'a timeout', error: new FakeExecError(null, '') },
    { name: 'a non-exec failure', error: new TypeError('boom') },
  ])('does not retry for $name', async ({ error }) => {
    const { exec, calls } = makeExec(async () => {
      throw error;
    });

    await expect(listGitWorktrees(exec)).rejects.toBe(error);
    expect(calls).toHaveLength(1);
  });

  it('propagates a failure of the fallback attempt without a third try', async () => {
    const failure = new FakeExecError(128, 'fatal: not a git repository');
    const { exec, calls } = makeExec(async (args) => {
      if (args.includes('-z')) throw new FakeExecError(129, UNKNOWN_Z);
      throw failure;
    });

    await expect(listGitWorktrees(exec)).rejects.toBe(failure);
    expect(calls).toHaveLength(2);
  });

  it('still rejects malformed -z output without falling back', async () => {
    const { exec, calls } = makeExec(async () => ({ stdout: 'worktree /repo\nHEAD 1\n\n' }));

    await expect(listGitWorktrees(exec)).rejects.toBeInstanceOf(GitWorktreeListParseError);
    expect(calls).toHaveLength(1);
  });
});
