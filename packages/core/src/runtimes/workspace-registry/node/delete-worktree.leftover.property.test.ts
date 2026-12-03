import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeDeleteWorktree } from './delete-worktree';
import { createRegistryGitContext } from './git-context';

// Law: deleting a directory left behind by a failed worktree removal either refuses, changing
// nothing, or removes exactly that directory. Whatever the directory holds (nested
// repositories, submodule pointers, links out of it) and wherever it sits (inside or around
// the repository, inside or around a worktree git lists), nothing outside it changes, and it
// is removed only when it holds no other repository and overlaps no repository or listed
// worktree. The seed, and the run count when FC_NUM_RUNS is set, come from
// tooling/vitest/setup-fast-check.mjs.

// Each case runs several git processes (~40 ms): without FC_NUM_RUNS this property runs 35
// cases (about 1.3 s) instead of the global 100; a set FC_NUM_RUNS still applies.
const DEFAULT_RUNS = process.env.FC_NUM_RUNS ? {} : { numRuns: 35 };

type Placement =
  | 'alone'
  | 'inside-repo'
  | 'contains-repo'
  | 'inside-worktree'
  | 'contains-worktree';
type Item = 'file' | 'dir' | 'nested-repo' | 'submodule' | 'link-out-dir' | 'link-out-file';

const placement = fc.constantFrom<Placement>(
  'alone',
  'inside-repo',
  'contains-repo',
  'inside-worktree',
  'contains-worktree'
);
const items = fc.array(
  fc.constantFrom<Item>('file', 'dir', 'nested-repo', 'submodule', 'link-out-dir', 'link-out-file'),
  { maxLength: 4 }
);

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

async function makeRepo(at: string): Promise<string> {
  await fs.mkdir(at, { recursive: true });
  git(at, 'init', '--initial-branch=main');
  await fs.writeFile(path.join(at, 'README.md'), 'canary\n');
  git(at, 'add', '.');
  git(at, 'commit', '-m', 'initial');
  return at;
}

/** Every path under `root` except Git's own `.git` internals, links not followed. */
async function snapshot(root: string, skip?: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (full === skip) continue;
      const key = path.relative(root, full);
      if (entry.isSymbolicLink()) out[key] = `link:${await fs.readlink(full)}`;
      else if (entry.isDirectory()) {
        out[key] = 'dir';
        if (entry.name !== '.git') await walk(full);
      } else out[key] = `file:${await fs.readFile(full, 'utf8')}`;
    }
  }
  await walk(root);
  return out;
}

describe('deleting a leftover worktree directory', () => {
  const gitContext = createRegistryGitContext();
  let root: string;
  let repo: string;
  let run = 0;

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-leftover-prop-')));
    repo = await makeRepo(path.join(root, 'repo'));
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('refuses, or removes only the leftover itself', async () => {
    await fc.assert(
      fc.asyncProperty(placement, items, async (where, contents) => {
        run += 1;
        const space = path.join(root, `run-${run}`);
        const outside = path.join(space, 'outside');
        await fs.mkdir(outside, { recursive: true });
        await fs.writeFile(path.join(outside, 'canary'), 'outside\n');

        let repository = repo;
        let leftover = path.join(space, 'wt');
        if (where === 'inside-repo') leftover = path.join(repo, `sub-${run}`, 'wt');
        if (where === 'contains-repo') repository = await makeRepo(path.join(leftover, 'repo'));
        if (where === 'inside-worktree' || where === 'contains-worktree') {
          const live =
            where === 'inside-worktree' ? path.join(space, 'live') : path.join(leftover, 'live');
          await fs.mkdir(path.dirname(live), { recursive: true });
          git(repo, 'worktree', 'add', '--detach', '--no-checkout', live, 'main');
          await fs.writeFile(path.join(live, 'work'), 'uncommitted\n');
          if (where === 'inside-worktree') leftover = path.join(live, 'wt');
        }
        await fs.mkdir(leftover, { recursive: true });
        const gitdir = path.join(repository, '.git', 'worktrees', path.basename(leftover));
        await fs.writeFile(path.join(leftover, '.git'), `gitdir: ${gitdir}\n`);
        for (const [index, item] of contents.entries()) {
          const at = path.join(leftover, `item-${index}`);
          if (item === 'file') await fs.writeFile(at, 'own\n');
          if (item === 'dir') {
            await fs.mkdir(at);
            await fs.writeFile(path.join(at, 'own'), 'own\n');
          }
          if (item === 'nested-repo') {
            await fs.mkdir(path.join(at, '.git'), { recursive: true });
            await fs.writeFile(path.join(at, 'canary'), 'nested\n');
          }
          if (item === 'submodule') {
            await fs.mkdir(at);
            await fs.writeFile(path.join(at, '.git'), 'gitdir: ../.git/modules/x\n');
            await fs.writeFile(path.join(at, 'canary'), 'submodule\n');
          }
          if (item === 'link-out-dir') await fs.symlink(outside, at);
          if (item === 'link-out-file') await fs.symlink(path.join(outside, 'canary'), at);
        }

        const removable =
          where === 'alone' &&
          !contents.some((item) => item === 'nested-repo' || item === 'submodule');
        const aroundOf = async () => ({
          space: await snapshot(space, leftover),
          repo: await snapshot(repo, leftover),
        });
        const around = await aroundOf();
        const within = await snapshot(leftover);

        const result = await executeDeleteWorktree({
          git: gitContext,
          repositoryPath: repository,
          worktreePath: leftover,
          deleteBranch: false,
          branchHint: null,
          createdByRegistry: true,
        });

        expect({ where, contents, status: result.status }).toEqual({
          where,
          contents,
          status: removable ? 'succeeded' : 'failed',
        });
        // Nothing outside the leftover changed (repositories, worktrees, link targets).
        expect(await aroundOf()).toEqual(around);
        if (removable) {
          await expect(fs.lstat(leftover)).rejects.toMatchObject({ code: 'ENOENT' });
        } else {
          expect(await snapshot(leftover)).toEqual(within);
        }
        // Each case starts from the same repository: drop what this one added.
        await fs.rm(space, { recursive: true, force: true });
        await fs.rm(path.join(repo, `sub-${run}`), { recursive: true, force: true });
        git(repo, 'worktree', 'prune');
      }),
      DEFAULT_RUNS
    );
  }, 600_000);
});
