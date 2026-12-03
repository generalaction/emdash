import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  GitWorktreeListParseError,
  listGitWorktrees,
  parseGitWorktreeList,
  parseGitWorktreeListNewline,
  type GitWorktreeListEntry,
  type GitWorktreeListExec,
} from './worktree-list';

/*
 * Laws of `git worktree list --porcelain` parsing:
 *
 * 1. For every list of worktrees (paths of any characters except NUL, including newlines),
 *    parsing the `-z` output Git writes for it returns exactly that list.
 * 2. For every proper prefix of such output (a truncated read), parsing either throws
 *    GitWorktreeListParseError or returns a prefix of the list: never shifted values.
 * 3. For paths without line breaks, the newline format parses to the same list.
 * 4. For every interleaving of listings on several git binaries, a binary that rejects `-z`
 *    is asked for `-z` at most once, and every listing returns the worktrees.
 *
 * Guards:
 * - 4cbe308519 (#3540) worktree paths containing a newline were truncated or shifted by
 *   newline-split parsers (laws 1, 2).
 * - d9ef6f860f (#3540) `-z` support was re-probed with a failing spawn on every listing
 *   (law 4).
 */

/** Text without NUL; with `lineBreaks: false`, also without CR or LF (built, not filtered). */
const safeText = (options: { maxLength: number; lineBreaks: boolean }) =>
  fc
    .string({
      unit: fc.oneof(
        {
          weight: 1,
          arbitrary: fc.constantFrom(
            ...(options.lineBreaks ? ['\n', '\r'] : []),
            ' ',
            '\t',
            '/',
            '\\',
            'worktree '
          ),
        },
        { weight: 4, arbitrary: fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }) }
      ),
      maxLength: options.maxLength,
    })
    .map((text) => text.replace(options.lineBreaks ? /\0/g : /[\0\r\n]/g, ''));

/** Non-empty text: a fixed first character keeps it non-empty without rejecting samples. */
const nonEmpty = (options: { maxLength: number; lineBreaks: boolean }) =>
  safeText(options).map((text) => `w${text}`);

/** A reason as Git prints it after `locked `/`prunable `: non-empty, no surrounding blanks. */
const reason = (lineBreaks: boolean) =>
  safeText({ maxLength: 11, lineBreaks }).map((text) => `r${text}r`.trim());

const hex40 = fc.stringMatching(/^[0-9a-f]{40}$/);

type Fixture = { entry: GitWorktreeListEntry; lockReason: string | null; bare: boolean };

const worktreeOf = (lineBreaks: boolean): fc.Arbitrary<Fixture> =>
  fc
    .record({
      path: nonEmpty({ maxLength: 19, lineBreaks }),
      head: hex40,
      kind: fc.constantFrom('branch', 'detached', 'bare'),
      branchName: nonEmpty({ maxLength: 11, lineBreaks }),
      locked: fc.boolean(),
      lockReason: fc.option(reason(lineBreaks), { nil: null }),
      prunable: fc.boolean(),
      prunableReason: fc.option(reason(lineBreaks), { nil: null }),
    })
    .map((w) => ({
      bare: w.kind === 'bare',
      lockReason: w.locked ? w.lockReason : null,
      entry: {
        path: w.path,
        head: w.kind === 'bare' ? null : w.head,
        branch: w.kind === 'branch' ? `refs/heads/${w.branchName}` : null,
        detached: w.kind === 'detached',
        locked: w.locked,
        prunable: w.prunable,
        prunableReason: w.prunable ? w.prunableReason : null,
      },
    }));

/** The fields Git prints for one worktree, in Git's order. */
function fields({ entry, lockReason, bare }: Fixture): string[] {
  const out = [`worktree ${entry.path}`];
  if (bare) out.push('bare');
  if (entry.head !== null) out.push(`HEAD ${entry.head}`);
  if (entry.branch !== null) out.push(`branch ${entry.branch}`);
  if (entry.detached) out.push('detached');
  if (entry.locked) out.push(lockReason === null ? 'locked' : `locked ${lockReason}`);
  if (entry.prunable) {
    out.push(entry.prunableReason === null ? 'prunable' : `prunable ${entry.prunableReason}`);
  }
  return out;
}

function zOutput(worktrees: readonly Fixture[]): string {
  return worktrees.map((w) => `${fields(w).join('\0')}\0\0`).join('');
}

function newlineOutput(worktrees: readonly Fixture[]): string {
  return worktrees.map((w) => `${fields(w).join('\n')}\n\n`).join('');
}

const worktrees = fc.array(worktreeOf(true), { maxLength: 5 });
const worktreesWithoutLineBreaks = fc.array(worktreeOf(false), { maxLength: 5 });

describe('git worktree list properties', () => {
  it('parses the -z output of every worktree list back to that list', () => {
    fc.assert(
      fc.property(worktrees, (list) => {
        expect(parseGitWorktreeList(zOutput(list))).toEqual(list.map((w) => w.entry));
      })
    );
  });

  it('never returns shifted values for truncated -z output', () => {
    fc.assert(
      fc.property(
        fc.array(worktreeOf(true), { minLength: 1, maxLength: 5 }),
        fc.nat(),
        (list, cut) => {
          const full = zOutput(list);
          const prefix = full.slice(0, cut % full.length);
          let parsed: GitWorktreeListEntry[];
          try {
            parsed = parseGitWorktreeList(prefix);
          } catch (error) {
            expect(error).toBeInstanceOf(GitWorktreeListParseError);
            return;
          }
          const expected = list.map((w) => w.entry);
          expect(parsed).toEqual(expected.slice(0, parsed.length));
        }
      )
    );
  });

  it('parses the newline output of lists without line breaks in values to the same list', () => {
    fc.assert(
      fc.property(worktreesWithoutLineBreaks, (list) => {
        expect(parseGitWorktreeListNewline(newlineOutput(list))).toEqual(list.map((w) => w.entry));
      })
    );
  });

  let binaryGeneration = 0;

  it('asks each git binary that rejects -z for it at most once', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }),
        fc.array(fc.nat(), { minLength: 1, maxLength: 12 }),
        worktrees,
        async (supportsZ, calls, list) => {
          // The -z memory is module state, so every run uses fresh binary names.
          binaryGeneration += 1;
          const zAttempts = new Map<string, number>();
          const execs: GitWorktreeListExec[] = supportsZ.map((supported, index) => {
            const file = `/git-${binaryGeneration}-${index}`;
            return {
              file,
              async exec(args) {
                if (args.includes('-z')) {
                  zAttempts.set(file, (zAttempts.get(file) ?? 0) + 1);
                  if (!supported) {
                    throw Object.assign(new Error('usage'), {
                      exitCode: 129,
                      stderr: "error: unknown switch `z'",
                    });
                  }
                  return { stdout: zOutput(list) };
                }
                return { stdout: newlineOutput(list) };
              },
            };
          });

          for (const call of calls) {
            const index = call % execs.length;
            const exec = execs[index];
            if (!exec) throw new Error('unreachable');
            expect(await listGitWorktrees(exec)).toEqual(
              supportsZ[index]
                ? list.map((w) => w.entry)
                : parseGitWorktreeListNewline(newlineOutput(list))
            );
          }

          supportsZ.forEach((supported, index) => {
            if (!supported) {
              expect(zAttempts.get(`/git-${binaryGeneration}-${index}`) ?? 0).toBeLessThanOrEqual(
                1
              );
            }
          });
        }
      )
    );
  });
});
