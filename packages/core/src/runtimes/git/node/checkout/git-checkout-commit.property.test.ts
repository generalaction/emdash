/**
 * Property test for committing through a pre-commit hook, against a real repository under
 * `os.tmpdir()`.
 *
 * Law: for every pre-commit hook outcome (exit code, message on stderr) and either choice of
 * skipping hooks, a commit succeeds exactly when the hook exits 0 or hooks are skipped; when it
 * fails, the error carries the hook's own message, so the user sees why.
 *
 * Guards:
 * - b35f15c40d improve: git commit error messages and add skip-hooks option (#1709),
 *   skip-hooks half only (the error-message half is not guarded here).
 */
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';
import { createBoundExec } from '#services/exec/api';
import { GitCheckout } from './git-checkout';

// Slow property: the time limit follows agents/workflows/testing.md.
const timeoutMs = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
// About 50 cases fit in the run-time budget, so that is the default; a run count set
// through FC_NUM_RUNS (anything other than the global default of 100) still applies.
const RUN_COUNT = (fc.readConfigureGlobal().numRuns ?? 100) === 100 ? { numRuns: 50 } : {};

const execFileAsync = promisify(execFile);

let repo: string;
let checkout: GitCheckout;
let counter = 0;
const git = async (...args: string[]) => execFileAsync('git', args, { cwd: repo });

beforeAll(async () => {
  repo = await realpath(await mkdtemp(path.join(tmpdir(), 'git-commit-prop-')));
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test User');
  const gitDir = path.join(repo, '.git');
  const identity = {
    repositoryId: gitDir,
    objectStoreId: path.join(gitDir, 'objects'),
    checkoutId: JSON.stringify([repo, gitDir]),
    checkoutRoot: repo,
    gitDir,
    gitCommonDir: gitDir,
    objectStoreDir: path.join(gitDir, 'objects'),
  } as CheckoutIdentity;
  checkout = new GitCheckout({ identity, exec: createBoundExec({ file: 'git', cwd: repo }) });
});

afterAll(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe('GitCheckout.commit with a pre-commit hook', () => {
  it(
    'succeeds exactly when the hook passes or is skipped, and otherwise reports its message',
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(0, 1, 2, 127),
          fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,20}$/),
          fc.boolean(),
          async (exitCode, message, noVerify) => {
            const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
            await writeFile(hook, `#!/bin/sh\necho "lint: ${message}" >&2\nexit ${exitCode}\n`);
            await chmod(hook, 0o755);
            // Empty commits keep each run to the hook and the commit itself.
            const result = await checkout.commit(`change ${counter++}`, {
              noVerify,
              allowEmpty: true,
            });
            expect(result.success).toBe(noVerify || exitCode === 0);
            if (!result.success) {
              expect(JSON.stringify(result.error)).toContain(`lint: ${message}`);
            }
          }
        ),
        { ...RUN_COUNT, interruptAfterTimeLimit: timeoutMs * 0.8, markInterruptAsFailure: true }
      );
    },
    timeoutMs
  );
});
