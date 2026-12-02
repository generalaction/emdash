import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { GitLogParseError } from '#runtimes/git/node/checkout/errors';
import { createBoundExec, type BoundExec } from '#services/exec/api';
import { getCommit, getLog, parseDecoratedTags, parseLogRecords } from './log';

const execFileAsync = promisify(execFile);
const hash = 'a'.repeat(40);

function record(fields: string[], terminated = true): string {
  const output = fields.join('\0');
  return terminated ? `${output}\0` : output;
}

describe('parseLogRecords', () => {
  it('accepts empty output', () => {
    expect(parseLogRecords('', new Set())).toEqual([]);
  });

  it('rejects a field count that is not a multiple of the record size', () => {
    expect(() => parseLogRecords(`${hash}\0`, new Set())).toThrow(GitLogParseError);
  });

  it('rejects an unterminated record even when the last decoration is empty', () => {
    expect(() =>
      parseLogRecords(record([hash, '', 'subject', '', 'author', '1', ''], false), new Set())
    ).toThrow(GitLogParseError);
  });

  it('keeps an empty final decoration field in a terminated record', () => {
    expect(
      parseLogRecords(record([hash, '', 'subject', '', 'author', '1', '']), new Set())
    ).toMatchObject([{ hash, subject: 'subject', tags: [] }]);
  });

  it('rejects malformed commit hashes', () => {
    expect(() =>
      parseLogRecords(record(['bad', '', 'subject', '', 'author', '1', '']), new Set())
    ).toThrow("invalid commit hash 'bad'");
  });

  it('rejects malformed parent hashes', () => {
    expect(() =>
      parseLogRecords(record([hash, 'not-a-hash', 'subject', '', 'author', '1', '']), new Set())
    ).toThrow('invalid parent hash in commit');
  });

  it('rejects non-numeric author dates', () => {
    expect(() =>
      parseLogRecords(record([hash, '', 'subject', '', 'author', '12partial', '']), new Set())
    ).toThrow("invalid author date '12partial'");
  });

  it('accepts negative numeric author dates', () => {
    expect(
      parseLogRecords(record([hash, '', 'subject', '', 'author', '-1', '']), new Set())
    ).toEqual([expect.objectContaining({ date: -1000 })]);
  });
});

describe('parseDecoratedTags', () => {
  it('keeps a tag name that contains a comma', () => {
    expect(parseDecoratedTags('tag: refs/tags/v1,2')).toEqual(['v1,2']);
  });

  it('splits multiple decorations only on the comma-space separator', () => {
    expect(
      parseDecoratedTags(
        'HEAD -> refs/heads/main, tag: refs/tags/v1,2, tag: refs/tags/v3, refs/remotes/origin/main'
      )
    ).toEqual(['v1,2', 'v3']);
  });

  it('accepts short decorations and non-ASCII tag names', () => {
    expect(parseDecoratedTags('tag: v1,2-é')).toEqual(['v1,2-é']);
  });

  it('ignores malformed or non-tag decorations', () => {
    expect(parseDecoratedTags('')).toEqual([]);
    expect(parseDecoratedTags('tag: ')).toEqual([]);
    expect(parseDecoratedTags('HEAD -> refs/heads/main')).toEqual([]);
  });
});

describe('getLog tags', () => {
  it('reports tags whose names contain commas from a real repository', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'emdash-log-tags-'));
    try {
      await execFileAsync('git', ['init', '--quiet'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
      await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
      // Ignore the developer's global signing and hooks, which could fail the commit.
      await execFileAsync(
        'git',
        [
          '-c',
          'commit.gpgsign=false',
          '-c',
          'core.hooksPath=',
          'commit',
          '--allow-empty',
          '-m',
          'initial',
        ],
        { cwd: repo }
      );
      await execFileAsync('git', ['-c', 'tag.gpgsign=false', 'tag', 'v1,2'], { cwd: repo });
      await execFileAsync('git', ['-c', 'tag.gpgsign=false', 'tag', 'v3'], { cwd: repo });

      const log = await getLog(createBoundExec({ file: 'git', cwd: repo }), { limit: 1 });

      expect(log.commits).toHaveLength(1);
      expect([...(log.commits[0]?.tags ?? [])].sort()).toEqual(['v1,2', 'v3']);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('log command options', () => {
  it('disables signature display for log and commit reads', async () => {
    const calls: string[][] = [];
    const exec: BoundExec = {
      file: 'git',
      cwd: '/repo',
      async exec(args) {
        calls.push(args);
        if (args[0] === 'log') {
          return { stdout: record([hash, '', 'subject', '', 'author', '1', '']), stderr: '' };
        }
        if (args[0] === 'rev-list' && args[1] === '--count') {
          return { stdout: '1\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      async execStreaming() {
        return undefined;
      },
      async execBuffer() {
        return { stdout: Buffer.from(''), stderr: '' };
      },
      spawn() {
        throw new Error('not used');
      },
      withCwd() {
        return this;
      },
    };

    await getLog(exec, { limit: 1 });
    await getCommit(exec, hash);

    const logCalls = calls.filter((args) => args[0] === 'log');
    expect(logCalls).toHaveLength(2);
    for (const args of logCalls) expect(args).toContain('--no-show-signature');
  });
});
