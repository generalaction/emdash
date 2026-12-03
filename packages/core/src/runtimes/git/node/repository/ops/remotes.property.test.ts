import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { BoundExec } from '#services/exec/api';
import { computeRemotesState } from './remotes';

// Property: `git remote -v` parsing round-trips. For every list of remotes with distinct
// names (git refname components: no whitespace) and any single-line URLs (spaces,
// tabs, brackets, parentheses, non-ASCII), with optional partial-clone ` [<filter>]`
// annotations, CRLF line endings and push lines that differ from fetch lines,
// computeRemotesState returns exactly the fetch remotes, in order, with verbatim URLs.
//
// Guards:
// - d21ac9d0b9 / 8094afe2c8 (#3515): remote URLs/paths containing spaces were dropped by
//   the `\S+` regex, so local-path remotes such as `/Users/me/My Repos/x` vanished.

const params = { seed: 0x3515, numRuns: Number(process.env.FC_NUM_RUNS ?? 100) };

function remoteExec(stdout: string): BoundExec {
  const fail = () => {
    throw new Error('unexpected git execution');
  };
  return {
    file: 'git',
    cwd: '/repo',
    exec: async () => ({ stdout, stderr: '' }),
    execStreaming: fail,
    execBuffer: fail,
    spawn: fail,
    withCwd() {
      return this;
    },
  } as BoundExec;
}

const nameArb = fc.stringMatching(/^[A-Za-z0-9._/-]{1,12}$/);
const urlArb = fc
  .string({
    unit: fc.oneof(
      fc.constantFrom(' ', '\t', '[', ']', '(', ')', ':', '/', '@', 'é', '\r'),
      fc.string({ minLength: 1, maxLength: 1, unit: 'grapheme' })
    ),
    minLength: 1,
    maxLength: 24,
  })
  .filter((url) => !url.includes('\n') && url.trim().length > 0);

const remoteArb = fc.record({
  name: nameArb,
  url: urlArb,
  pushUrl: fc.option(urlArb, { nil: undefined }),
  filter: fc.option(fc.constantFrom('blob:none', 'tree:0'), { nil: undefined }),
  crlf: fc.boolean(),
});

describe('computeRemotesState (property)', () => {
  it('returns every fetch remote with its verbatim URL', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(remoteArb, { selector: (remote) => remote.name, maxLength: 5 }),
        async (remotes) => {
          const stdout = remotes
            .flatMap(({ name, url, pushUrl, filter, crlf }) => {
              const eol = crlf ? '\r' : '';
              return [
                `${name}\t${url} (fetch)${filter ? ` [${filter}]` : ''}${eol}`,
                `${name}\t${pushUrl ?? url} (push)${eol}`,
              ];
            })
            .join('\n');
          const state = await computeRemotesState(remoteExec(`${stdout}\n`));
          expect(state.remotes).toEqual(remotes.map(({ name, url }) => ({ name, url })));
        }
      ),
      params
    );
  });
});
