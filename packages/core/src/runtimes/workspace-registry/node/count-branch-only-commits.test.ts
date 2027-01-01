import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countBranchOnlyCommits } from './count-branch-only-commits';
import { createRegistryGitContext } from './git-context';
import { git, makeRepo } from './registry-test-support';

describe('countBranchOnlyCommits', () => {
  let root: string;
  let repo: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'branch-only-'));
    repo = await makeRepo(root, 'repo');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const commit = (message: string) => git(repo, 'commit', '--allow-empty', '-m', message);
  const branchWithCommits = (name: string, from: string, ...messages: string[]) => {
    git(repo, 'switch', '--create', name, from);
    for (const message of messages) commit(message);
    git(repo, 'switch', 'main');
  };
  const count = (...branches: string[]) =>
    countBranchOnlyCommits(createRegistryGitContext(), repo, branches);

  it('counts the commits of a never-pushed branch', async () => {
    branchWithCommits('task', 'main', 'one', 'two');

    expect(await count('task')).toEqual({ commits: 2, branches: ['task'] });
  });

  it('counts commits shared by the deleted branches once', async () => {
    branchWithCommits('a', 'main', 'one', 'two');
    git(repo, 'branch', 'b', 'a');

    expect(await count('a')).toEqual({ commits: 0, branches: [] });
    expect(await count('a', 'b')).toEqual({ commits: 2, branches: ['a', 'b'] });
  });

  it('counts every commit of stacked branches deleted together', async () => {
    branchWithCommits('a', 'main', 'one', 'two');
    branchWithCommits('b', 'a', 'three');

    expect(await count('a', 'b')).toEqual({ commits: 3, branches: ['a', 'b'] });
  });

  it('names only the branches that lose commits', async () => {
    branchWithCommits('a', 'main', 'one');
    git(repo, 'branch', 'empty', 'main');

    expect(await count('a', 'empty')).toEqual({ commits: 1, branches: ['a'] });
  });

  it.each([
    ['another branch', ['branch', 'keeper', 'task']],
    ['a remote-tracking ref', ['update-ref', 'refs/remotes/origin/task', 'task']],
    ['a tag', ['tag', 'kept', 'task']],
  ])('counts nothing that %s still holds', async (_name, args) => {
    branchWithCommits('task', 'main', 'one');
    git(repo, ...args);

    expect(await count('task')).toEqual({ commits: 0, branches: [] });
  });

  it('is not confused by a file or a tag with an ambiguous name', async () => {
    branchWithCommits('task', 'main', 'one');
    git(repo, 'tag', 'task', 'main');
    await fs.writeFile(path.join(repo, 'HEAD'), '');

    expect(await count('task')).toEqual({ commits: 1, branches: ['task'] });
  });

  it('ignores a branch that no longer exists', async () => {
    branchWithCommits('task', 'main', 'one');

    expect(await count('gone')).toEqual({ commits: 0, branches: [] });
    expect(await count('gone', 'task')).toEqual({ commits: 1, branches: ['task'] });
  });
});
