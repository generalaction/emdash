import { describe, expect, it } from 'vitest';
import { GitWorktreeListParseError, parseGitWorktreeList } from '#primitives/git/api';
import type { HostAbsolutePath } from '#primitives/path/api';
import { toWorktreeSummaries } from './worktrees';

const parsePath = (filePath: string) => filePath as unknown as HostAbsolutePath;

/** Parses `-z` output and maps it onto summaries, as the repository does. */
function parseWorktreeList(stdout: string) {
  return toWorktreeSummaries(parseGitWorktreeList(stdout), parsePath);
}

/** Builds `git worktree list --porcelain -z` output for one record. */
function record(fields: string[]): string {
  return `${fields.join('\0')}\0\0`;
}

describe('toWorktreeSummaries', () => {
  it('keeps prunable reasons from porcelain output', () => {
    const worktrees = parseWorktreeList(
      [
        record(['worktree /repo', 'HEAD 123', 'branch refs/heads/main']),
        record([
          'worktree /repo/stale',
          'HEAD 456',
          'branch refs/heads/feature/stale',
          'prunable gitdir file points to non-existent location',
        ]),
      ].join('')
    );

    expect(worktrees[1]).toMatchObject({
      worktreePath: '/repo/stale',
      prunable: true,
      prunableReason: 'gitdir file points to non-existent location',
    });
  });

  it('keeps bare prunable, locked, and detached summaries', () => {
    const worktrees = parseWorktreeList(
      [
        record(['worktree /repo', 'HEAD 123', 'branch refs/heads/main']),
        record(['worktree /repo/detached', 'HEAD 456', 'detached', 'locked', 'prunable']),
      ].join('')
    );

    expect(worktrees[1]).toMatchObject({
      worktreePath: '/repo/detached',
      head: { kind: 'detached' },
      locked: true,
      prunable: true,
    });
    expect(worktrees[1]?.prunableReason).toBeUndefined();
  });

  it('keeps a worktree path containing a newline whole', () => {
    const worktrees = parseWorktreeList(
      [
        record(['worktree /repo', 'HEAD 123', 'branch refs/heads/main']),
        record(['worktree /repo/line\nbreak', 'HEAD 456', 'branch refs/heads/feature/x']),
      ].join('')
    );

    expect(worktrees[1]).toMatchObject({
      worktreePath: '/repo/line\nbreak',
      isMain: false,
      head: { kind: 'branch', ref: 'refs/heads/feature/x' },
    });
  });

  it('marks a branch without a commit as unborn', () => {
    const [worktree] = parseWorktreeList(
      record([
        'worktree /repo',
        'HEAD 0000000000000000000000000000000000000000',
        'branch refs/heads/main',
      ])
    );

    expect(worktree?.head).toEqual({ kind: 'unborn', ref: 'refs/heads/main' });
  });

  it('fails on truncated output instead of returning shifted values', () => {
    expect(() => parseWorktreeList('worktree /repo\0HEAD 123\0branch refs/heads/main')).toThrow(
      GitWorktreeListParseError
    );
  });
});
