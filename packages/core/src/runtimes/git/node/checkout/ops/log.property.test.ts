import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { BoundExec } from '#services/exec/api';
import { getLog } from './log';

// Property: commit history round-trips through `git log`. A small model of git renders
// whatever `--format=` getLog asks for (%H %P %s %b %an %at %D %x00 and literal text,
// records terminated by NUL under -z, by newline otherwise, decorations in
// `--decorate=full` form). For every list of commits whose subjects, bodies and author
// names contain any characters except NUL (control characters such as \x1e and
// \x1f included) and whose tags are any valid ref names (commas included), getLog
// returns exactly those commits.
//
// Guards:
// - 0bb1da2b5c (#3258): \x1e / \x1f in a commit message split records and fields, so
//   history showed garbled or shifted commits.
// - 4cbb650dbb: a tag name containing a comma (`v1,2`) was truncated when parsing
//   decorations.

const params = { seed: 0x3258, numRuns: Number(process.env.FC_NUM_RUNS ?? 100) };

type ModelCommit = {
  hash: string;
  parents: string[];
  subject: string;
  body: string;
  author: string;
  date: number;
  tags: string[];
  pushed: boolean;
};

const anyText = (exclude: RegExp, maxLength: number) =>
  fc
    .string({
      unit: fc.oneof(
        fc.constantFrom('\x1e', '\x1f', '\x01', '\x7f', '\t', '\r', ' ', ',', ':', 'é'),
        fc.string({ minLength: 1, maxLength: 1, unit: 'grapheme-ascii' })
      ),
      maxLength,
    })
    .map((text) => text.replace(exclude, ''));

const hashArb = fc.stringMatching(/^[0-9a-f]{40}$/);
const tagArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9.,_-]{0,8}$/);

const commitArb: fc.Arbitrary<ModelCommit> = fc.record({
  hash: hashArb,
  parents: fc.array(hashArb, { maxLength: 2 }),
  // git joins a multi-line subject; the model's subjects are single-line.
  subject: anyText(/[\0\n]/g, 16),
  body: anyText(/\0/g, 24),
  author: anyText(/[\0\n<>]/g, 10),
  date: fc.integer({ min: 0, max: 2 ** 31 }),
  tags: fc.uniqueArray(tagArb, { maxLength: 3 }),
  pushed: fc.boolean(),
});

function renderLog(commits: ModelCommit[], args: string[]): string {
  const format = args.find((arg) => arg.startsWith('--format='))!.slice('--format='.length);
  const terminator = args.includes('-z') ? '\0' : '\n';
  return commits
    .map((commit) => {
      const decorations = commit.tags.map((tag) => `tag: refs/tags/${tag}`).join(', ');
      return (
        format.replace(/%(x00|an|at|H|P|s|b|D)/g, (_match, code: string) => {
          switch (code) {
            case 'x00':
              return '\0';
            case 'an':
              return commit.author;
            case 'at':
              return String(commit.date);
            case 'H':
              return commit.hash;
            case 'P':
              return commit.parents.join(' ');
            case 's':
              return commit.subject;
            case 'b':
              return commit.body.length > 0 ? `${commit.body}\n` : '';
            case 'D':
              return decorations;
            default:
              return '';
          }
        }) + terminator
      );
    })
    .join('');
}

function gitModel(commits: ModelCommit[]): BoundExec {
  const fail = () => {
    throw new Error('unexpected git execution');
  };
  return {
    file: 'git',
    cwd: '/repo',
    exec: async (args: string[]) => {
      if (args[0] === 'log') return { stdout: renderLog(commits, args), stderr: '' };
      if (args[0] === 'rev-list' && args.includes('--count')) {
        return { stdout: `${commits.length}\n`, stderr: '' };
      }
      if (args[0] === 'rev-list') {
        const pushed = commits.filter((commit) => commit.pushed).map((commit) => commit.hash);
        return { stdout: pushed.map((hash) => `${hash}\n`).join(''), stderr: '' };
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
    execStreaming: fail,
    execBuffer: fail,
    spawn: fail,
    withCwd() {
      return this;
    },
  } as unknown as BoundExec;
}

describe('getLog (property)', () => {
  it('returns every commit verbatim whatever its message contains', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(commitArb, { selector: (commit) => commit.hash, maxLength: 4 }),
        async (commits) => {
          const result = await getLog(gitModel(commits));
          expect(result.commits).toEqual(
            commits.map((commit) => ({
              hash: commit.hash,
              parents: commit.parents,
              subject: commit.subject,
              body: commit.body.trim(),
              author: commit.author,
              date: commit.date * 1000,
              isPushed: commit.pushed,
              tags: commit.tags,
            }))
          );
        }
      ),
      params
    );
  });
});
