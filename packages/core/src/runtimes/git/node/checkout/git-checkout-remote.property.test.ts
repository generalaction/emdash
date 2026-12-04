/**
 * Property test: push and publish write only to a remote configured in the repository.
 *
 * Law: for every string given as the remote of `push` or `publish`, against real repositories
 * under `os.tmpdir()` (a work repository whose only remote is `origin`, a bare repository beside
 * it and one above it), the operation either rejects the value or the value is `origin`; the
 * repositories beside and above, and the work repository's config, are never changed.
 * With no remote given, push uses the destination the repository's own Git configuration names
 * for the branch (`branch.<name>.remote`), as Git does; that may be a URL, as `gh pr checkout`
 * sets for a branch of another repository.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';
import { createBoundExec } from '#services/exec/api';
import { GitCheckout } from './git-checkout';

const git = promisify(execFile);
// Real git per run: the time limit follows the configured run count (agents/workflows/testing.md).
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = { interruptAfterTimeLimit: timeout * 0.8, markInterruptAsFailure: true };

let base: string;
let work: string;
let checkout: GitCheckout;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'git-remote-prop-')));
  const root = path.join(base, 'root');
  work = path.join(root, 'work');
  await mkdir(work, { recursive: true });
  for (const bare of [
    path.join(root, 'origin.git'),
    path.join(root, 'beside.git'),
    path.join(base, 'above.git'),
  ]) {
    await git('git', ['init', '--bare', '-b', 'main', bare]);
  }
  await git('git', ['init', '-b', 'main'], { cwd: work });
  await git('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
  await git('git', ['config', 'user.name', 'Test User'], { cwd: work });
  await writeFile(path.join(work, 'file.txt'), 'content\n');
  await git('git', ['add', 'file.txt'], { cwd: work });
  await git('git', ['commit', '-m', 'init'], { cwd: work });
  await git('git', ['remote', 'add', 'origin', path.join(root, 'origin.git')], { cwd: work });
  const gitDir = path.join(work, '.git');
  const identity = {
    repositoryId: gitDir,
    objectStoreId: path.join(gitDir, 'objects'),
    checkoutId: JSON.stringify([work, gitDir]),
    checkoutRoot: work,
    gitDir,
    gitCommonDir: gitDir,
    objectStoreDir: path.join(gitDir, 'objects'),
  } as CheckoutIdentity;
  checkout = new GitCheckout({ identity, exec: createBoundExec({ file: 'git', cwd: work }) });
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

/** Files (and their contents) of the repositories that must never change. */
async function snapshot(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.set(path.relative(base, full), await readFile(full, 'latin1'));
    }
  }
  await walk(path.join(base, 'root', 'beside.git'));
  await walk(path.join(base, 'above.git'));
  files.set('work-config', await readFile(path.join(work, '.git', 'config'), 'utf8'));
  return files;
}

const remote = fc.oneof(
  fc.constantFrom(
    'origin',
    '../beside.git',
    '../../above.git',
    '..',
    '.',
    '',
    '-x',
    'upstream',
    'origin/../../beside.git',
    'beside.git'
  ),
  fc
    .constantFrom('beside.git', 'above.git')
    .map((name) => (name === 'beside.git' ? path.join(base, 'root', name) : path.join(base, name))),
  fc.constantFrom('root/beside.git', 'above.git').map((rel) => `file://${path.join(base, rel)}`),
  fc.string({ maxLength: 8 })
);

describe('push and publish remotes', () => {
  it(
    'push and publish write only to a configured remote',
    async () => {
      // Nothing may ever change these repositories: one snapshot is the reference for every run.
      const unchanged = await snapshot();
      await fc.assert(
        fc.asyncProperty(fc.constantFrom('push', 'publish'), remote, async (op, value) => {
          const result = await (
            op === 'push' ? checkout.push({ remote: value }) : checkout.publish(value)
          ).catch(() => ({ success: false as const }));
          if (op === 'publish' && value === 'origin') {
            // Publishing sets the upstream: put the config back for the next run.
            await git('git', ['config', '--unset', 'branch.main.remote'], { cwd: work });
            await git('git', ['config', '--unset', 'branch.main.merge'], { cwd: work });
          }
          if (value !== 'origin') expect(result.success).toBe(false);
          expect(await snapshot()).toEqual(unchanged);
        }),
        interrupt
      );
    },
    timeout
  );

  it('with no remote given, push uses the destination configured for the branch', async () => {
    const dir = path.join(base, 'configured-upstream');
    const repo = path.join(dir, 'work');
    const upstream = path.join(dir, 'upstream.git');
    await mkdir(repo, { recursive: true });
    await git('git', ['init', '--bare', '-b', 'main', upstream]);
    const run = (...args: string[]) => git('git', args, { cwd: repo });
    await run('init', '-b', 'feature');
    await run('config', 'user.email', 'test@example.com');
    await run('config', 'user.name', 'Test User');
    await run('remote', 'add', 'origin', path.join(base, 'root', 'origin.git'));
    // A URL upstream that `git remote` does not list, as `gh pr checkout` configures.
    const url = `file://${upstream}`;
    await run('config', 'branch.feature.remote', url);
    await run('config', 'branch.feature.merge', 'refs/heads/feature');
    await writeFile(path.join(repo, 'file.txt'), 'content\n');
    await run('add', 'file.txt');
    await run('commit', '-m', 'feature');
    const gitDir = path.join(repo, '.git');
    const featureCheckout = new GitCheckout({
      identity: {
        repositoryId: gitDir,
        objectStoreId: path.join(gitDir, 'objects'),
        checkoutId: JSON.stringify([repo, gitDir]),
        checkoutRoot: repo,
        gitDir,
        gitCommonDir: gitDir,
        objectStoreDir: path.join(gitDir, 'objects'),
      } as CheckoutIdentity,
      exec: createBoundExec({ file: 'git', cwd: repo }),
    });

    const result = await featureCheckout.push({});
    expect(result.success).toBe(true);
    const head = (await run('rev-parse', 'HEAD')).stdout.trim();
    const pushed = await git('git', ['rev-parse', 'refs/heads/feature'], { cwd: upstream });
    expect(pushed.stdout.trim()).toBe(head);
  });
});
