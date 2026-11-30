import { describe, expect, it } from 'vitest';
import { GitWorktreeListParseError, parseGitWorktreeList, shortBranchName } from './worktree-list';

/** Builds `-z` porcelain output: NUL-separated fields, an empty field ending each record. */
function record(fields: string[]): string {
  return `${fields.join('\0')}\0\0`;
}

function output(...records: string[]): string {
  return records.join('');
}

describe('parseGitWorktreeList', () => {
  it('returns no entries for empty output', () => {
    expect(parseGitWorktreeList('')).toEqual([]);
  });

  it('parses a main worktree', () => {
    expect(
      parseGitWorktreeList(record(['worktree /repo', 'HEAD 1234abcd', 'branch refs/heads/main']))
    ).toEqual([
      {
        path: '/repo',
        head: '1234abcd',
        branch: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        lockedReason: null,
        prunable: false,
        prunableReason: null,
      },
    ]);
  });

  it('parses main and linked worktrees in Git order', () => {
    const entries = parseGitWorktreeList(
      output(
        record(['worktree /repo', 'HEAD 1111', 'branch refs/heads/main']),
        record(['worktree /repo/feature one', 'HEAD 2222', 'branch refs/heads/feature/one'])
      )
    );

    expect(entries.map((entry) => entry.path)).toEqual(['/repo', '/repo/feature one']);
    expect(entries[1]).toMatchObject({
      head: '2222',
      branch: 'refs/heads/feature/one',
      detached: false,
    });
  });

  it('records a detached HEAD', () => {
    const [entry] = parseGitWorktreeList(
      record(['worktree /repo/detached', 'HEAD 4567', 'detached'])
    );

    expect(entry).toMatchObject({ head: '4567', branch: null, detached: true });
  });

  it('records a bare main worktree without HEAD or branch fields', () => {
    const [entry] = parseGitWorktreeList(record(['worktree /repo/bare.git', 'bare']));

    expect(entry).toEqual({
      path: '/repo/bare.git',
      head: null,
      branch: null,
      detached: false,
      bare: true,
      locked: false,
      lockedReason: null,
      prunable: false,
      prunableReason: null,
    });
  });

  it('records a lock with its reason', () => {
    const [entry] = parseGitWorktreeList(
      record([
        'worktree /repo/locked',
        'HEAD 1234',
        'branch refs/heads/locked',
        'locked offline drive',
      ])
    );

    expect(entry).toMatchObject({ locked: true, lockedReason: 'offline drive' });
  });

  it('records a lock without a reason', () => {
    const [entry] = parseGitWorktreeList(
      record(['worktree /repo/locked', 'HEAD 1234', 'branch refs/heads/locked', 'locked'])
    );

    expect(entry).toMatchObject({ locked: true, lockedReason: null });
  });

  it('records a prune reason', () => {
    const [entry] = parseGitWorktreeList(
      record([
        'worktree /repo/stale',
        'HEAD 1234',
        'branch refs/heads/stale',
        'prunable gitdir file points to non-existent location',
      ])
    );

    expect(entry).toMatchObject({
      prunable: true,
      prunableReason: 'gitdir file points to non-existent location',
    });
  });

  it('records prunable without a reason', () => {
    const [entry] = parseGitWorktreeList(record(['worktree /repo/stale', 'prunable']));

    expect(entry).toMatchObject({ prunable: true, prunableReason: null });
  });

  it('keeps a path with spaces intact', () => {
    const [entry] = parseGitWorktreeList(
      record(['worktree /repo/feature with spaces', 'HEAD 1234', 'branch refs/heads/space'])
    );

    expect(entry?.path).toBe('/repo/feature with spaces');
  });

  it('keeps a non-ASCII path intact', () => {
    const [entry] = parseGitWorktreeList(
      record(['worktree /repo/café/ワークスペース', 'HEAD 1234', 'branch refs/heads/unicode'])
    );

    expect(entry?.path).toBe('/repo/café/ワークスペース');
  });

  it('keeps a path containing a newline intact', () => {
    const path = '/repo/line\nbreak';
    const [entry] = parseGitWorktreeList(
      record([`worktree ${path}`, 'HEAD 1234', 'branch refs/heads/newline'])
    );

    expect(entry?.path).toBe(path);
    expect(entry?.branch).toBe('refs/heads/newline');
  });

  it('keeps a Windows drive path intact', () => {
    const [entry] = parseGitWorktreeList(
      record(['worktree C:/Users/Test User/repo', 'HEAD 1234', 'branch refs/heads/main'])
    );

    expect(entry?.path).toBe('C:/Users/Test User/repo');
  });

  it('parses every field of a fully populated record', () => {
    const [entry] = parseGitWorktreeList(
      record([
        'worktree C:/repos/mine with space/café',
        'HEAD abcdef',
        'branch refs/heads/topic',
        'detached',
        'bare',
        'locked maintenance window',
        'prunable gitdir file points to non-existent location',
      ])
    );

    expect(entry).toEqual({
      path: 'C:/repos/mine with space/café',
      head: 'abcdef',
      branch: 'refs/heads/topic',
      detached: true,
      bare: true,
      locked: true,
      lockedReason: 'maintenance window',
      prunable: true,
      prunableReason: 'gitdir file points to non-existent location',
    });
  });

  it('parses several records and ignores fields it does not know', () => {
    const entries = parseGitWorktreeList(
      output(
        record(['worktree /a', 'HEAD 1', 'branch refs/heads/a', 'future-field value']),
        record(['worktree /b', 'HEAD 2', 'detached'])
      )
    );

    expect(entries.map((entry) => entry.path)).toEqual(['/a', '/b']);
    expect(entries[0]).toMatchObject({ branch: 'refs/heads/a' });
  });

  it.each([
    {
      name: 'a record missing its final terminator',
      stdout: 'worktree /repo\0HEAD 123\0branch refs/heads/main',
    },
    { name: 'output ending after a single NUL', stdout: 'worktree /repo\0HEAD 123\0' },
    { name: 'newline-delimited output', stdout: 'worktree /repo\nHEAD 123\n\n' },
    { name: 'a lone terminator', stdout: '\0\0' },
    { name: 'a field outside any record', stdout: 'HEAD 123\0\0' },
    {
      name: 'a field after the last record',
      stdout: `${record(['worktree /repo'])}HEAD 123\0\0`,
    },
    { name: 'an extra empty field between records', stdout: `${record(['worktree /a'])}\0\0` },
    { name: 'a worktree record without a path', stdout: record(['worktree ']) },
    {
      name: 'a record started before the previous one ended',
      stdout: 'worktree /a\0worktree /b\0\0',
    },
  ])('rejects $name', ({ stdout }) => {
    expect(() => parseGitWorktreeList(stdout)).toThrow(GitWorktreeListParseError);
    expect(() => parseGitWorktreeList(stdout)).toThrow(
      /^Malformed `git worktree list --porcelain -z` output: /
    );
  });
});

describe('shortBranchName', () => {
  it('strips the refs/heads/ prefix', () => {
    expect(shortBranchName('refs/heads/main')).toBe('main');
    expect(shortBranchName('refs/heads/feature/x')).toBe('feature/x');
  });

  it('returns other refs unchanged', () => {
    expect(shortBranchName('main')).toBe('main');
    expect(shortBranchName('refs/remotes/origin/main')).toBe('refs/remotes/origin/main');
  });
});
