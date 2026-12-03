import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { PortableRelativePath } from '#primitives/path/api';
import type { BoundExec } from '#services/exec/api';
import { getCommitFiles } from './log';

// Property: a commit's file list round-trips through `git diff-tree`. A model of git
// renders --numstat / --name-status the way git does: NUL-framed and verbatim under -z,
// otherwise one line per file with C-quoted paths (core.quotePath) and `old => new`
// renames. For every list of changed files whose names contain spaces, tabs, quotes,
// backslashes, newlines and non-ASCII, with adds, modifications, deletes, renames and
// binary counts, getCommitFiles returns exactly those files with their status and counts.
//
// Guards:
// - f8450bd7c3 (#3243): commit file lookup parsed git's quoted, escaped display paths as
//   names, so files with special characters were missing or misnamed in a commit's list.

const params = { seed: 0x3243, numRuns: Number(process.env.FC_NUM_RUNS ?? 100) };
// The status a reader of `git diff-tree --name-status` expects for each code.
const STATUS_OF = { A: 'added', M: 'modified', D: 'deleted', R100: 'renamed' } as const;

type Change = {
  code: 'A' | 'M' | 'D' | 'R100';
  path: string;
  oldPath: string;
  additions: number | null;
  deletions: number | null;
};

const nameArb = fc.string({
  unit: fc.oneof(
    fc.constantFrom(' ', '\t', '"', '\\', '\n', 'é', '=', '>'),
    fc.stringMatching(/^[a-z]$/)
  ),
  minLength: 1,
  maxLength: 8,
});
const changeArb: fc.Arbitrary<Change> = fc.record({
  code: fc.constantFrom<Change['code']>('A', 'M', 'D', 'R100'),
  path: nameArb.map((name) => `dir/${name}`),
  oldPath: nameArb.map((name) => `old/${name}`),
  additions: fc.option(fc.nat(500), { nil: null }),
  deletions: fc.option(fc.nat(500), { nil: null }),
});

function cQuote(name: string): string {
  if (!/[\t\n"\\]|[^\x20-\x7e]/u.test(name)) return name;
  let out = '"';
  for (const byte of Buffer.from(name, 'utf8')) {
    const ch = String.fromCharCode(byte);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\n') out += '\\n';
    else if (byte < 0x20 || byte > 0x7e) out += `\\${byte.toString(8).padStart(3, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

const count = (value: number | null) => (value === null ? '-' : String(value));

function render(changes: Change[], args: string[]): string {
  const z = args.includes('-z');
  const numstat = args.includes('--numstat');
  return changes
    .map((change) => {
      const renamed = change.code === 'R100';
      if (numstat) {
        const counts = `${count(change.additions)}\t${count(change.deletions)}\t`;
        if (z)
          return renamed
            ? `${counts}\0${change.oldPath}\0${change.path}\0`
            : `${counts}${change.path}\0`;
        return renamed
          ? `${counts}${cQuote(change.oldPath)} => ${cQuote(change.path)}\n`
          : `${counts}${cQuote(change.path)}\n`;
      }
      if (z)
        return renamed
          ? `${change.code}\0${change.oldPath}\0${change.path}\0`
          : `${change.code}\0${change.path}\0`;
      return renamed
        ? `${change.code}\t${cQuote(change.oldPath)}\t${cQuote(change.path)}\n`
        : `${change.code}\t${cQuote(change.path)}\n`;
    })
    .join('');
}

function gitModel(changes: Change[]): BoundExec {
  const fail = () => {
    throw new Error('unexpected git execution');
  };
  return {
    file: 'git',
    cwd: '/repo',
    exec: async (args: string[]) => {
      if (args[0] === 'cat-file') {
        return { stdout: `tree ${'b'.repeat(40)}\nparent ${'c'.repeat(40)}\n\nmsg\n`, stderr: '' };
      }
      if (args[0] === 'diff-tree') return { stdout: render(changes, args), stderr: '' };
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

describe('getCommitFiles (property)', () => {
  it('lists every changed file with its exact name, status and counts', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(changeArb, { selector: (change) => change.path, maxLength: 5 }),
        async (changes) => {
          const files = await getCommitFiles(
            gitModel(changes),
            'a'.repeat(40),
            (filePath) => filePath as PortableRelativePath
          );
          expect(files).toEqual(
            changes.map((change) => ({
              path: change.path,
              status: STATUS_OF[change.code],
              additions: change.additions ?? 0,
              deletions: change.deletions ?? 0,
            }))
          );
        }
      ),
      params
    );
  });
});
