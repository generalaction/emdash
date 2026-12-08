import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';
import type { BoundExec } from '#services/exec/api';
import { GitCheckout } from './git-checkout';

// Law: a push names its target. For every remote name a caller passes to
// `push({ remote, force })`, git is run as `push --progress [--force-with-lease] <remote>`:
// the remote is the repository argument, so git sends the branch there and ignores
// `branch.<name>.remote`, `branch.<name>.pushRemote` and `remote.pushDefault` (git-push(1),
// "<repository>"); without a remote, no repository argument is passed and git's own
// configuration decides. A name that git would read as an option is refused before git runs.
//
// Carries the guarantee of 3449cb0e55 (a push went to the tracking remote when the caller had
// chosen another) over to `GitCheckout.push`, which replaced the service that fix changed.
// Dropping the remote argument fails this property.

/** A git that has `remotes` configured and records every command it is asked to run. */
function recordingExec(calls: string[][], remotes: string[]): BoundExec {
  const exec = async (args: string[]) => {
    calls.push(args);
    return {
      stdout: args[0] === 'remote' ? remotes.map((name) => `${name}\n`).join('') : '',
      stderr: '',
    };
  };
  return {
    file: 'git',
    cwd: '/repo',
    exec,
    execStreaming: async (args: string[]) => {
      calls.push(args);
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    execBuffer: async () => ({ stdout: Buffer.alloc(0), stderr: '' }),
    spawn: () => {
      throw new Error('unexpected spawn');
    },
    withCwd() {
      return this;
    },
  } as unknown as BoundExec;
}

const identity = {
  repositoryId: '/repo/.git',
  objectStoreId: '/repo/.git/objects',
  checkoutId: '["/repo","/repo/.git"]',
  checkoutRoot: '/repo',
  gitDir: '/repo/.git',
  gitCommonDir: '/repo/.git',
  objectStoreDir: '/repo/.git/objects',
} as CheckoutIdentity;

const nameArb = fc.oneof(
  fc.stringMatching(/^[a-z][a-z0-9._-]{0,10}$/),
  fc.constantFrom('origin', 'fork', 'upstream', 'my-fork', 'a.b')
);
const remoteArb = fc.oneof(nameArb, fc.constantFrom('-o', '--mirror', '-'));

describe('GitCheckout.push (property)', () => {
  it('passes the chosen remote as the repository argument', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(nameArb, { maxLength: 4 }),
        fc.option(remoteArb, { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        async (configured, generated, pickConfigured, force) => {
          // Half the time the caller names one of the configured remotes.
          const remote = pickConfigured && configured.length > 0 ? configured[0] : generated;
          const calls: string[][] = [];
          const checkout = new GitCheckout({ identity, exec: recordingExec(calls, configured) });
          let outcome: unknown;
          try {
            outcome = await checkout.push({ remote, force });
          } catch {
            outcome = 'refused';
          }
          const push = calls.find((args) => args[0] === 'push');
          if (remote?.startsWith('-')) {
            expect(outcome).toBe('refused');
            expect(push).toBeUndefined();
          } else if (remote !== undefined && !configured.includes(remote)) {
            expect(outcome).toMatchObject({ success: false, error: { type: 'no_remote' } });
            expect(push).toBeUndefined();
          } else {
            expect(outcome).toMatchObject({ success: true });
            expect(push).toEqual([
              'push',
              '--progress',
              ...(force ? ['--force-with-lease'] : []),
              ...(remote ? [remote] : []),
            ]);
          }
        }
      )
    );
  });
});
