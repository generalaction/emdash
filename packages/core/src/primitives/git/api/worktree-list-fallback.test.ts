import { describe, expect, it } from 'vitest';
import {
  GitWorktreeListParseError,
  listGitWorktrees,
  parseGitWorktreeListNewline,
} from './worktree-list';

const UNKNOWN_Z = "error: unknown switch `z'\nusage: git worktree list [-v | --porcelain]\n";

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

  it('parses worktrees with every field, in Git order', () => {
    const stdout = [
      'worktree /repo',
      'HEAD 1111',
      'branch refs/heads/main',
      '',
      'worktree /repo wt/feature with spaces',
      'HEAD 2222',
      'detached',
      'locked offline drive',
      'prunable gitdir file points to non-existent location',
      '',
      'worktree /srv/repo.git',
      'bare',
      '',
    ].join('\n');

    expect(parseGitWorktreeListNewline(stdout)).toEqual([
      {
        path: '/repo',
        head: '1111',
        branch: 'refs/heads/main',
        detached: false,
        locked: false,
        prunable: false,
        prunableReason: null,
      },
      {
        path: '/repo wt/feature with spaces',
        head: '2222',
        branch: null,
        detached: true,
        locked: true,
        prunable: true,
        prunableReason: 'gitdir file points to non-existent location',
      },
      {
        path: '/srv/repo.git',
        head: null,
        branch: null,
        detached: false,
        locked: false,
        prunable: false,
        prunableReason: null,
      },
    ]);
  });

  it('is lenient: no trailing blank line, CRLF, a missing separator, unknown lines', () => {
    const stdout = 'worktree /a\r\nHEAD 1\r\nfuture-field x\r\nworktree /b\nHEAD 2';

    expect(parseGitWorktreeListNewline(stdout)).toEqual([
      expect.objectContaining({ path: '/a', head: '1' }),
      expect.objectContaining({ path: '/b', head: '2' }),
    ]);
  });
});

describe('listGitWorktrees', () => {
  // The unsupported-`-z` memory is keyed by git binary, so each test uses its own `file`.
  let nextFile = 0;

  function makeExec(handler: (args: string[]) => Promise<{ stdout: string }>) {
    const calls: string[][] = [];
    const seen: Array<{ timeoutMs?: number } | undefined> = [];
    const exec = {
      file: `git-${nextFile++}`,
      exec: async (args: string[], options?: { timeoutMs?: number }) => {
        calls.push(args);
        seen.push(options);
        return await handler(args);
      },
    };
    return { exec, calls, seen };
  }

  const legacyGit = async (args: string[]) => {
    if (args.includes('-z')) throw new FakeExecError(129, UNKNOWN_Z);
    return { stdout: 'worktree /repo\nHEAD 1\nbranch refs/heads/main\n\n' };
  };

  it('uses -z when git supports it', async () => {
    const { exec, calls } = makeExec(async () => ({
      stdout: 'worktree /repo\0HEAD 1\0branch refs/heads/main\0\0',
    }));

    await expect(listGitWorktrees(exec)).resolves.toEqual([
      expect.objectContaining({ path: '/repo', branch: 'refs/heads/main' }),
    ]);
    expect(calls).toEqual([['worktree', 'list', '--porcelain', '-z']]);
  });

  it('falls back to the newline format when -z is unknown, forwarding options', async () => {
    const { exec, calls, seen } = makeExec(legacyGit);

    await expect(listGitWorktrees(exec, { timeoutMs: 5_000 })).resolves.toEqual([
      expect.objectContaining({ path: '/repo', branch: 'refs/heads/main' }),
    ]);
    expect(calls).toEqual([
      ['worktree', 'list', '--porcelain', '-z'],
      ['worktree', 'list', '--porcelain'],
    ]);
    expect(seen).toEqual([{ timeoutMs: 5_000 }, { timeoutMs: 5_000 }]);
  });

  it('spawns once on later listings after -z was rejected', async () => {
    const { exec, calls } = makeExec(legacyGit);

    await listGitWorktrees(exec);
    await listGitWorktrees(exec);
    await listGitWorktrees(exec);

    expect(calls.filter((args) => args.includes('-z'))).toHaveLength(1);
    expect(calls.filter((args) => !args.includes('-z'))).toHaveLength(3);
  });

  it('does not share the memory between git binaries', async () => {
    const legacy = makeExec(legacyGit);
    const modern = makeExec(async () => ({ stdout: 'worktree /repo\0\0' }));

    await listGitWorktrees(legacy.exec);
    await listGitWorktrees(modern.exec);

    expect(modern.calls).toEqual([['worktree', 'list', '--porcelain', '-z']]);
  });

  it.each([
    { name: 'a different exit code', error: new FakeExecError(128, UNKNOWN_Z) },
    { name: 'a null exit code (timeout)', error: new FakeExecError(null, UNKNOWN_Z) },
    { name: 'a different unknown switch', error: new FakeExecError(129, "unknown switch `q'") },
    { name: 'a usage error without the diagnostic', error: new FakeExecError(129, 'usage: git') },
    { name: 'a non-exec failure', error: new TypeError('boom') },
  ])('does not fall back for $name', async ({ error }) => {
    const { exec, calls } = makeExec(async () => {
      throw error;
    });

    await expect(listGitWorktrees(exec)).rejects.toBe(error);
    await expect(listGitWorktrees(exec)).rejects.toBe(error);
    expect(calls).toHaveLength(2);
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
