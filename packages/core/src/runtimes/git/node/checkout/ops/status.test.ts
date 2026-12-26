import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '@emdash/shared/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkoutStatusStateSchema } from '#runtimes/git/api/checkout/states/status';
import { createBoundExec } from '#services/exec/api';
import { buildStatusState, computeStatusState } from './status';
import { UntrackedStatsCache } from './untracked-stats';

const execFileAsync = promisify(execFile);
const UNUSUAL_NAMES = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'] as const;

const repos: string[] = [];
afterEach(async () => {
  delete (Object.prototype as Record<string, unknown>).index;
  await Promise.all(repos.splice(0).map((repo) => rm(repo, { recursive: true, force: true })));
});

async function git(repo: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, { cwd: repo });
}

async function repoWithUnusualFiles(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'emdash-status-proto-'));
  repos.push(repo);
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test User']);
  for (const name of [...UNUSUAL_NAMES, 'normal.txt']) {
    await writeFile(path.join(repo, name), `${name}\n`);
  }
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'init']);
  return repo;
}

describe('computeStatusState with file names that are Object.prototype members', () => {
  it('reports every changed file as its own entry and leaves prototypes alone', async () => {
    const repo = await repoWithUnusualFiles();
    // Unstaged edits to two of them, staged edits to the other two, and untracked files in a
    // directory with the same names.
    await writeFile(path.join(repo, '__proto__'), 'changed\n');
    await writeFile(path.join(repo, 'constructor'), 'changed\n');
    await writeFile(path.join(repo, 'toString'), 'changed\n');
    await writeFile(path.join(repo, 'hasOwnProperty'), 'changed\n');
    await git(repo, ['add', 'toString', 'hasOwnProperty']);
    await execFileAsync('mkdir', ['dir'], { cwd: repo });
    await writeFile(path.join(repo, 'dir', '__proto__'), 'new\n');

    const state = await computeStatusState(
      createBoundExec({ file: 'git', cwd: repo }),
      path.join(repo, '.git')
    );

    expect(state.kind).toBe('ok');
    if (state.kind !== 'ok') return;
    const entries = state.entries as Record<string, { index: string; worktree: string }>;
    expect(Object.keys(entries).sort()).toEqual(
      ['__proto__', 'constructor', 'dir/__proto__', 'hasOwnProperty', 'toString'].sort()
    );
    expect(Object.getOwnPropertyDescriptor(entries, '__proto__')?.value).toMatchObject({
      path: '__proto__',
      index: 'unmodified',
      worktree: 'modified',
    });
    expect(Object.getOwnPropertyDescriptor(entries, 'constructor')?.value).toMatchObject({
      worktree: 'modified',
    });
    expect(Object.getOwnPropertyDescriptor(entries, 'toString')?.value).toMatchObject({
      index: 'modified',
    });
    expect(Object.getOwnPropertyDescriptor(entries, 'hasOwnProperty')?.value).toMatchObject({
      index: 'modified',
    });
    expect(state.summary).toEqual({ staged: 2, unstaged: 2, conflicted: 0, untracked: 1 });
    expect(({} as Record<string, unknown>).index).toBeUndefined();

    // What the Wire transports deliver: structured clone and JSON keep every entry as own data.
    for (const copy of [structuredClone(state), JSON.parse(JSON.stringify(state))]) {
      expect(Object.keys(copy.entries).sort()).toEqual(Object.keys(entries).sort());
      expect(Object.getPrototypeOf(copy.entries)).toBe(Object.prototype);
      expect(Object.getOwnPropertyDescriptor(copy.entries, '__proto__')?.value.path).toBe(
        '__proto__'
      );
    }
  });
});

describe('computeStatusState with unrepresentable paths', () => {
  it('keeps a representable rename destination and logs the skipped source once', () => {
    const warn = vi.fn();
    const state = buildStatusState(
      [
        { x: 'R', y: ' ', rename: 'ok.txt', path: 'C:\\Users\\me\\old.txt' },
        { x: '?', y: '?', path: 'C:\\Users\\me\\other.txt' },
      ],
      'none',
      { warn } as unknown as Logger
    );

    expect(state.kind).toBe('ok');
    if (state.kind !== 'ok') return;
    expect(Object.keys(state.entries)).toEqual(['ok.txt']);
    expect((state.entries as Record<string, unknown>)['ok.txt']).toMatchObject({
      path: 'ok.txt',
      index: 'renamed',
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      'Git status skipped an unrepresentable path',
      expect.objectContaining({ path: 'C:\\Users\\me\\old.txt' })
    );
  });

  it('does not log the same skipped path on every refresh', () => {
    const warn = vi.fn();
    const logger = { warn } as unknown as Logger;
    const loggedPaths = new Set<string>();
    const entries = [{ x: '?', y: '?', path: 'C:\\Users\\me\\file.txt' }];

    buildStatusState(entries, 'none', logger, loggedPaths);
    buildStatusState(entries, 'none', logger, loggedPaths);

    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('status of file names that start with backslashes', () => {
  it('keeps them as entries instead of skipping them as UNC paths', () => {
    const warn = vi.fn();
    const state = buildStatusState(
      [
        { x: '?', y: '?', path: '\\\\untracked.txt' },
        { x: 'A', y: 'M', path: 'dir/\\\\nested.txt' },
        { x: 'R', y: ' ', rename: '\\\\new.txt', path: '\\\\old.txt' },
        { x: ' ', y: 'M', path: '\\single.txt' },
      ],
      'none',
      { warn } as unknown as Logger
    );

    expect(warn).not.toHaveBeenCalled();
    expect(state).toEqual({
      kind: 'ok',
      entries: {
        '\\\\untracked.txt': expect.objectContaining({ index: 'untracked', worktree: 'untracked' }),
        'dir/\\\\nested.txt': expect.objectContaining({ index: 'added', worktree: 'modified' }),
        '\\\\new.txt': expect.objectContaining({ index: 'renamed', origPath: '\\\\old.txt' }),
        '\\single.txt': expect.objectContaining({ worktree: 'modified' }),
      },
      summary: { staged: 2, unstaged: 2, conflicted: 0, untracked: 1 },
      operation: 'none',
    });
  });

  it.skipIf(process.platform === 'win32')('reports real files in every state', async () => {
    const repo = await repoWithUnusualFiles();
    await execFileAsync('mkdir', ['dir'], { cwd: repo });
    await writeFile(path.join(repo, '\\\\modified.txt'), 'one\n');
    await writeFile(path.join(repo, '\\\\old.txt'), 'one\ntwo\nthree\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-m', 'backslash names']);
    await writeFile(path.join(repo, '\\\\modified.txt'), 'two\n');
    await git(repo, ['mv', '\\\\old.txt', '\\\\new.txt']);
    await writeFile(path.join(repo, 'dir', '\\\\staged.txt'), 'staged\n');
    await git(repo, ['add', 'dir']);
    await writeFile(path.join(repo, '\\\\untracked.txt'), 'one\ntwo\n');
    const warn = vi.fn();

    const state = await computeStatusState(
      createBoundExec({ file: 'git', cwd: repo }),
      path.join(repo, '.git'),
      { checkoutRoot: repo, stats: new UntrackedStatsCache() },
      { warn } as unknown as Logger
    );

    expect(warn).not.toHaveBeenCalled();
    expect(state).toEqual({
      kind: 'ok',
      entries: {
        '\\\\modified.txt': expect.objectContaining({ index: 'unmodified', worktree: 'modified' }),
        '\\\\new.txt': expect.objectContaining({ index: 'renamed', origPath: '\\\\old.txt' }),
        'dir/\\\\staged.txt': expect.objectContaining({ index: 'added' }),
        '\\\\untracked.txt': expect.objectContaining({
          index: 'untracked',
          untrackedStats: { lines: 2, binary: false },
        }),
      },
      summary: { staged: 2, unstaged: 1, conflicted: 0, untracked: 1 },
      operation: 'none',
    });
    // The Wire validates the state it sends against this schema outside production.
    expect(checkoutStatusStateSchema.parse(state)).toEqual(state);
  });
});

describe('computeStatusState untracked stats', () => {
  it('attaches host-computed stats to untracked entries only', async () => {
    const repo = await repoWithUnusualFiles();
    await writeFile(path.join(repo, 'normal.txt'), 'changed\nagain\n');
    await writeFile(path.join(repo, 'new.md'), 'one\ntwo\n');
    const binary = Buffer.alloc(64, 1);
    binary[3] = 0;
    await writeFile(path.join(repo, 'new.bin'), binary);
    const reads: string[] = [];
    const stats = new UntrackedStatsCache({ onRead: (file) => reads.push(file) });
    const exec = createBoundExec({ file: 'git', cwd: repo });

    const state = await computeStatusState(exec, path.join(repo, '.git'), {
      checkoutRoot: repo,
      stats,
    });

    expect(state.kind).toBe('ok');
    if (state.kind !== 'ok') return;
    const entries = state.entries as Record<string, { untrackedStats?: unknown }>;
    expect(entries['new.md']?.untrackedStats).toEqual({ lines: 2, binary: false });
    expect(entries['new.bin']?.untrackedStats).toEqual({ lines: null, binary: true });
    expect(entries['normal.txt']?.untrackedStats).toBeUndefined();
    expect(reads.sort()).toEqual(['new.bin', 'new.md']);

    // Without the cache (the shape an older host sends) entries carry no stats.
    const bare = await computeStatusState(exec, path.join(repo, '.git'));
    if (bare.kind !== 'ok') throw new Error('expected ok');
    expect(Object.values(bare.entries).every((entry) => entry.untrackedStats === undefined)).toBe(
      true
    );
  });
});
