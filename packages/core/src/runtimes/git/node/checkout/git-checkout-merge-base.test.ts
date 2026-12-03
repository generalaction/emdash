/**
 * A pull request's file diff starts at the merge base of its base and head, as the file list and
 * the forges do, never at the base branch tip (#3622). Real git, one temporary repository per case.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { PortableRelativePath } from '#primitives/path/api';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';
import { createBoundExec } from '#services/exec/api';
import { GitCheckout } from './git-checkout';

const run = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function repo(name = 'repo') {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), `emdash-merge-base-${name}-`)));
  dirs.push(dir);
  const git = async (...args: string[]) => (await run('git', args, { cwd: dir })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test User');
  const write = (file: string, content: string) => writeFile(path.join(dir, file), content);
  const commit = async (message: string) => {
    await git('add', '-A');
    await git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { dir, git, write, commit };
}

function checkoutOf(dir: string): GitCheckout {
  const gitDir = path.join(dir, '.git');
  const identity = {
    repositoryId: gitDir,
    objectStoreId: path.join(gitDir, 'objects'),
    checkoutId: JSON.stringify([dir, gitDir]),
    checkoutRoot: dir,
    gitDir,
    gitCommonDir: gitDir,
    objectStoreDir: path.join(gitDir, 'objects'),
  } as CheckoutIdentity;
  return new GitCheckout({ identity, exec: createBoundExec({ file: 'git', cwd: dir }) });
}

const commit = (sha: string) => ({ kind: 'commit' as const, sha });

/**
 * What the PR view shows: the file list of the merge-base range and, per file, the two sides of
 * its diff, read at the merge base the checkout reports and at the head.
 */
async function prView(checkout: GitCheckout, base: string, head: string) {
  const range = { base: commit(base), head: commit(head) };
  const files = await checkout.getChangedFiles(range);
  const mergeBase = await checkout.getMergeBase(range);
  const read = async (file: string, sha: string) => {
    const result = await checkout.getFile({
      path: file as PortableRelativePath,
      source: { kind: 'revision', revision: commit(sha) },
    });
    if (!result.success) throw new Error(JSON.stringify(result.error));
    return result.data.content;
  };
  const sides = Object.fromEntries(
    await Promise.all(
      files.map(async (f) => [f.path, [await read(f.path, mergeBase), await read(f.path, head)]])
    )
  ) as Record<string, [string | null, string | null]>;
  return { files: files.map((f) => [f.path, f.status]), mergeBase, sides };
}

describe('pull request file diffs start at the merge base', () => {
  it('ignores base changes made after the branch was cut, also in the same file', async () => {
    const r = await repo();
    await r.write('f.txt', 'one\ntwo\nthree\n');
    await r.write('other.txt', 'other\n');
    const forkPoint = await r.commit('A');
    await r.git('checkout', '-q', '-b', 'pr');
    await r.write('f.txt', 'ONE (pr)\ntwo\nthree\n');
    const head = await r.commit('pr change');
    await r.git('checkout', '-q', 'main');
    await r.write('f.txt', 'one\ntwo\nTHREE (main)\n');
    await r.write('other.txt', 'other (main)\n');
    const baseTip = await r.commit('main moves on');

    const view = await prView(checkoutOf(r.dir), baseTip, head);
    expect(view.mergeBase).toBe(forkPoint);
    expect(view.files).toEqual([['f.txt', 'modified']]);
    // Only the PR's own line differs; main's THREE does not show up reverted.
    expect(view.sides['f.txt']).toEqual(['one\ntwo\nthree\n', 'ONE (pr)\ntwo\nthree\n']);
  });

  it('starts after the base the PR branch merged back in', async () => {
    const r = await repo();
    await r.write('f.txt', 'one\ntwo\n');
    await r.commit('A');
    await r.git('checkout', '-q', '-b', 'pr');
    await r.write('pr.txt', 'pr\n');
    await r.commit('pr work');
    await r.git('checkout', '-q', 'main');
    await r.write('f.txt', 'one\ntwo (main)\n');
    const merged = await r.commit('main B');
    await r.git('checkout', '-q', 'pr');
    await r.git('merge', '-q', '--no-edit', 'main');
    await r.write('f.txt', 'one (pr)\ntwo (main)\n');
    const head = await r.commit('pr edits after merge');
    await r.git('checkout', '-q', 'main');
    await r.write('late.txt', 'late\n');
    const baseTip = await r.commit('main C');

    const view = await prView(checkoutOf(r.dir), baseTip, head);
    expect(view.mergeBase).toBe(merged);
    expect(view.files).toEqual([
      ['f.txt', 'modified'],
      ['pr.txt', 'added'],
    ]);
    expect(view.sides['f.txt']).toEqual(['one\ntwo (main)\n', 'one (pr)\ntwo (main)\n']);
  });

  it('shows added, deleted and renamed files against the merge base', async () => {
    const r = await repo();
    await r.write('gone.txt', 'gone\n');
    await r.write('old-name.txt', 'moved content\nline 2\nline 3\nline 4\n');
    await r.commit('A');
    await r.git('checkout', '-q', '-b', 'pr');
    await unlink(path.join(r.dir, 'gone.txt'));
    await r.git('mv', 'old-name.txt', 'new-name.txt');
    await r.write('new.txt', 'new\n');
    const head = await r.commit('pr add, delete, rename');
    await r.git('checkout', '-q', 'main');
    await r.write('gone.txt', 'gone (main edit)\n');
    const baseTip = await r.commit('main edits the deleted file');

    const view = await prView(checkoutOf(r.dir), baseTip, head);
    expect(Object.fromEntries(view.files)).toMatchObject({
      'gone.txt': 'deleted',
      'new.txt': 'added',
    });
    expect(view.sides['gone.txt']).toEqual(['gone\n', null]);
    expect(view.sides['new.txt']).toEqual([null, 'new\n']);
    // A rename lists the new path; its old side reads that path at the merge base (absent there).
    expect(view.sides['new-name.txt']?.[1]).toBe('moved content\nline 2\nline 3\nline 4\n');
  });

  it('works for a fork PR whose head is only a fetched commit, not a local branch', async () => {
    const upstream = await repo('upstream');
    await upstream.write('f.txt', 'one\n');
    const forkPoint = await upstream.commit('A');
    const fork = await repo('fork');
    await fork.git('fetch', '-q', upstream.dir, 'main');
    await fork.git('reset', '-q', '--hard', 'FETCH_HEAD');
    await fork.write('f.txt', 'one (fork)\n');
    await fork.commit('fork change');
    await fork.git('update-ref', 'refs/pull/7/head', 'HEAD');
    await upstream.write('f.txt', 'one\nmain only\n');
    const baseTip = await upstream.commit('main moves on');
    // What the PR store does: fetch the forge's PR ref into a hidden ref.
    await upstream.git('fetch', '-q', fork.dir, '+refs/pull/7/head:refs/emdash/pr/7/head');
    const head = await upstream.git('rev-parse', 'refs/emdash/pr/7/head');

    const view = await prView(checkoutOf(upstream.dir), baseTip, head);
    expect(view.mergeBase).toBe(forkPoint);
    expect(view.sides['f.txt']).toEqual(['one\n', 'one (fork)\n']);
  });

  it('fails, rather than showing a diff, while the head commit is not fetched', async () => {
    const upstream = await repo('upstream');
    await upstream.write('f.txt', 'one\n');
    const baseTip = await upstream.commit('A');
    const fork = await repo('fork');
    await fork.git('fetch', '-q', upstream.dir, 'main');
    await fork.git('reset', '-q', '--hard', 'FETCH_HEAD');
    await fork.write('f.txt', 'one (fork)\n');
    const head = await fork.commit('not fetched upstream');

    const checkout = checkoutOf(upstream.dir);
    const range = { base: commit(baseTip), head: commit(head) };
    await expect(checkout.getChangedFiles(range)).rejects.toThrow();
    await expect(checkout.getMergeBase(range)).rejects.toThrow();
  });

  it('keeps a base that already is the merge base (GitLab base_sha) as it is', async () => {
    const r = await repo();
    await r.write('f.txt', 'one\n');
    const forkPoint = await r.commit('A');
    await r.git('checkout', '-q', '-b', 'pr');
    await r.write('f.txt', 'one (mr)\n');
    const head = await r.commit('mr change');

    const view = await prView(checkoutOf(r.dir), forkPoint, head);
    expect(view.mergeBase).toBe(forkPoint);
    expect(view.sides['f.txt']).toEqual(['one\n', 'one (mr)\n']);
  });
});
