import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import type { PortableRelativePath } from '#primitives/path/api';
import type { CheckoutStatusState } from '#runtimes/git/api';
import { checkoutIdentity, gitPath } from '#runtimes/git/node/testing/paths';
import { createBoundExec, ExecError } from '#services/exec/api';
import { GitCheckout } from './git-checkout';

const execFileAsync = promisify(execFile);

const quotedPaths = [
  'café.txt',
  ' leading.txt',
  ...(process.platform === 'win32'
    ? []
    : [
        'literal {old => new}.txt',
        'tab\tname.txt',
        'line\nname.txt',
        'trailing.txt ',
        'quote"name.txt',
        'back\\slash.txt',
        '\\\\leading-slashes.txt',
      ]),
];

async function makeRepo(): Promise<string> {
  const repo = await mkdtemp(path.join(tmpdir(), 'emdash-git-checkout-'));
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
  await writeFile(path.join(repo, 'tracked.txt'), 'before\n', 'utf8');
  await execFileAsync('git', ['add', 'tracked.txt'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });
  return realpath(repo);
}

async function makeCheckout(existingRepo?: string) {
  const repo = existingRepo ?? (await makeRepo());
  const identity = checkoutIdentity(repo);
  // LC_ALL=C keeps Git's diagnostics English, as in production.
  const exec = createBoundExec({
    file: 'git',
    cwd: repo,
    env: { ...process.env, LC_ALL: 'C' },
  });
  const checkout = new GitCheckout({ identity, exec });
  const cleanup = async () => {
    await rm(repo, { recursive: true, force: true });
  };
  return { repo, checkout, cleanup, exec };
}

type FileEdits = Record<string, string | null>;

/**
 * A checkout whose branch, remote and directory names all mention conflicts, with `theirs` pushed
 * but not yet fetched and `ours` committed locally. A `null` edit deletes the file.
 */
async function makeConflictNamedCheckout(theirs: FileEdits, ours?: FileEdits) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-git-pull-')));
  const origin = path.join(root, 'conflict-resolver.git');
  const repo = path.join(root, 'my merge conflict repo');
  await execFileAsync('git', ['init', '--bare', origin]);
  await rename(await makeRepo(), repo);
  const { checkout } = await makeCheckout(repo);
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });
  const commit = async (edits: FileEdits, message: string) => {
    for (const [filePath, content] of Object.entries(edits)) {
      if (content === null) await rm(path.join(repo, filePath));
      else await writeFile(path.join(repo, filePath), content, 'utf8');
    }
    await git('add', '--all');
    await git('commit', '-m', message);
  };

  await git('config', 'pull.rebase', 'false');
  await git('remote', 'add', 'origin', origin);
  await git('checkout', '-b', 'fix/conflict-check');
  await commit(theirs, 'theirs');
  await git('push', '--set-upstream', 'origin', 'fix/conflict-check');
  await git('reset', '--hard', 'HEAD^');
  await git('update-ref', 'refs/remotes/origin/fix/conflict-check', 'HEAD');
  if (ours) await commit(ours, 'ours');

  const cleanup = () => rm(root, { recursive: true, force: true });
  return { repo, checkout, git, cleanup };
}

function okStatus(model: CheckoutStatusState): Extract<CheckoutStatusState, { kind: 'ok' }> {
  expect(model.kind).toBe('ok');
  if (model.kind !== 'ok') throw new Error(`expected ok status, got ${model.kind}`);
  return model;
}

describe('GitCheckout', () => {
  it('keeps the canonical branch name when a tag has the same name', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await execFileAsync('git', ['tag', 'main'], { cwd: repo });

      await expect(checkout.getHead()).resolves.toMatchObject({
        kind: 'branch',
        ref: 'refs/heads/main',
        upstream: { kind: 'none' },
      });
    } finally {
      await cleanup();
    }
  });

  it('distinguishes remote upstream identity from tracking resolution', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    const remote = await mkdtemp(path.join(tmpdir(), 'emdash-git-checkout-remote-'));
    try {
      await execFileAsync('git', ['init', '--bare'], { cwd: remote });
      await execFileAsync('git', ['remote', 'add', 'origin', remote], { cwd: repo });

      await expect(checkout.publish('origin')).resolves.toMatchObject({
        success: true,
      });
      await expect(checkout.getHead()).resolves.toMatchObject({
        kind: 'branch',
        ref: 'refs/heads/main',
        upstream: {
          kind: 'remote',
          remote: 'origin',
          mergeRef: 'refs/heads/main',
          tracking: {
            kind: 'resolved',
            ref: 'refs/remotes/origin/main',
            ahead: 0,
            behind: 0,
          },
        },
      });

      await execFileAsync('git', ['update-ref', '-d', 'refs/remotes/origin/main'], { cwd: repo });
      await execFileAsync('git', ['config', 'branch.main.merge', 'refs/pull/7/head'], {
        cwd: repo,
      });
      await expect(checkout.getHead()).resolves.toMatchObject({
        kind: 'branch',
        upstream: {
          kind: 'remote',
          remote: 'origin',
          mergeRef: 'refs/pull/7/head',
          tracking: { kind: 'unresolved' },
        },
      });
    } finally {
      await cleanup();
      await rm(remote, { recursive: true, force: true });
    }
  });

  it('represents a local branch as a resolved upstream', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await execFileAsync('git', ['branch', 'other'], { cwd: repo });
      await execFileAsync('git', ['config', 'branch.main.remote', '.'], { cwd: repo });
      await execFileAsync('git', ['config', 'branch.main.merge', 'refs/heads/other'], {
        cwd: repo,
      });

      await expect(checkout.getHead()).resolves.toMatchObject({
        kind: 'branch',
        ref: 'refs/heads/main',
        upstream: {
          kind: 'local',
          mergeRef: 'refs/heads/other',
          tracking: { kind: 'resolved', ref: 'refs/heads/other' },
        },
      });
    } finally {
      await cleanup();
    }
  });

  it('reads status and head and tracks the staging lifecycle', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      const initialStatus = okStatus(await checkout.getStatus());
      expect(initialStatus.entries).toEqual({});
      expect(initialStatus.operation).toBe('none');
      expect(await checkout.getHead()).toMatchObject({ kind: 'branch', ref: 'refs/heads/main' });

      const trackedPath = gitPath('tracked.txt');
      await writeFile(path.join(repo, trackedPath), 'after\n', 'utf8');
      const dirty = okStatus(await checkout.getStatus());
      expect(dirty.entries[trackedPath]?.worktree).toBe('modified');

      const stageResult = await checkout.stage([trackedPath]);
      expect(stageResult.success).toBe(true);
      const staged = okStatus(await checkout.getStatus());
      expect(staged.entries[trackedPath]).toMatchObject({
        index: 'modified',
        worktree: 'unmodified',
      });
      expect(staged.summary).toMatchObject({ staged: 1, unstaged: 0 });

      const previousHead = await checkout.getHead();
      const previousOid = previousHead.kind === 'branch' ? previousHead.oid : '';
      const commitResult = await checkout.commit('update tracked');
      expect(commitResult.success).toBe(true);
      if (!commitResult.success) throw new Error('commit failed');
      expect(commitResult.data.hash).toMatch(/^[0-9a-f]{40}$/);

      const afterCommit = okStatus(await checkout.getStatus());
      expect(afterCommit.entries).toEqual({});
      expect(await checkout.getHead()).toMatchObject({
        kind: 'branch',
        ref: 'refs/heads/main',
        oid: commitResult.data.hash,
      });
      expect(commitResult.data.hash).not.toBe(previousOid);
    } finally {
      await cleanup();
    }
  });

  it('models untracked files and conflict-free summaries', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'fresh.txt'), 'hello\n', 'utf8');
      const model = okStatus(await checkout.getStatus());
      expect(model.entries[gitPath('fresh.txt')]).toMatchObject({
        index: 'untracked',
        worktree: 'untracked',
        isConflicted: false,
      });
      expect(model.summary).toMatchObject({ untracked: 1, staged: 0, unstaged: 0, conflicted: 0 });
    } finally {
      await cleanup();
    }
  });

  it('unstages both names of a renamed file and nothing else', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'old name.txt'), 'one\ntwo\nthree\n', 'utf8');
      await writeFile(path.join(repo, 'other.txt'), 'four\nfive\nsix\n', 'utf8');
      await execFileAsync('git', ['add', '-A'], { cwd: repo });
      await execFileAsync('git', ['commit', '-m', 'files'], { cwd: repo });
      await execFileAsync('git', ['mv', 'old name.txt', 'new name.txt'], { cwd: repo });
      await execFileAsync('git', ['mv', 'other.txt', 'moved.txt'], { cwd: repo });

      const result = await checkout.unstage(['new name.txt']);

      expect(result.success).toBe(true);
      const { stdout } = await execFileAsync('git', ['diff', '--cached', '--name-status'], {
        cwd: repo,
      });
      expect(stdout).toBe('R100\tother.txt\tmoved.txt\n');
    } finally {
      await cleanup();
    }
  });

  it('separates staged and unstaged changes', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'tracked.txt'), 'staged\n', 'utf8');
      await checkout.stage(['tracked.txt']);
      await writeFile(path.join(repo, 'tracked.txt'), 'unstaged\n', 'utf8');

      await expect(checkout.getChangedFiles({ kind: 'staged' })).resolves.toEqual([
        expect.objectContaining({ path: gitPath('tracked.txt'), additions: 1, deletions: 1 }),
      ]);
      await expect(checkout.getChangedFiles({ kind: 'unstaged' })).resolves.toEqual([
        expect.objectContaining({ path: gitPath('tracked.txt'), additions: 1, deletions: 1 }),
      ]);
    } finally {
      await cleanup();
    }
  });

  it('rejects paths outside its checkout root', async () => {
    const { checkout, cleanup } = await makeCheckout();
    try {
      await expect(
        checkout.getFile({
          path: '../secret.txt' as PortableRelativePath,
          source: { kind: 'index' },
        })
      ).rejects.toThrow('outside checkout');
      await expect(checkout.stage(['../secret.txt'])).resolves.toMatchObject({
        success: false,
        error: { type: 'git_error', message: expect.stringContaining('outside checkout') },
      });
    } finally {
      await cleanup();
    }
  });

  it.each(['staged', 'commit', 'root commit'] as const)(
    'preserves quoted paths and reads their content from a %s',
    async (target) => {
      const { repo, checkout, cleanup } = await makeCheckout();
      try {
        await execFileAsync('git', ['config', 'core.quotepath', 'true'], { cwd: repo });
        for (const filePath of quotedPaths) {
          await writeFile(path.join(repo, filePath), `content for ${filePath}\n`, 'utf8');
        }
        await execFileAsync('git', ['add', '--', ...quotedPaths], { cwd: repo });

        const expected = quotedPaths.map((filePath) => ({
          path: gitPath(filePath),
          status: 'added',
          additions: filePath.includes('\n') ? 2 : 1,
          deletions: 0,
        }));
        if (target === 'staged') {
          const changes = await checkout.getChangedFiles({ kind: 'staged' });
          expect(changes).toHaveLength(expected.length);
          expect(changes).toEqual(expect.arrayContaining(expected));
          for (const change of changes) {
            await expect(
              checkout.getFile({ path: change.path, source: { kind: 'index' } })
            ).resolves.toEqual({
              success: true,
              data: { content: `content for ${change.path}\n` },
            });
          }
          return;
        }

        await execFileAsync(
          'git',
          ['commit', ...(target === 'root commit' ? ['--amend'] : []), '-m', 'add quoted paths'],
          { cwd: repo }
        );
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo });
        const hash = stdout.trim();
        const files = await checkout.getCommitFiles(hash);
        if (target === 'root commit') {
          expected.push({
            path: gitPath('tracked.txt'),
            status: 'added',
            additions: 1,
            deletions: 0,
          });
        }
        expect(files).toHaveLength(expected.length);
        expect(files).toEqual(expect.arrayContaining(expected));
        for (const file of files) {
          await expect(
            checkout.getFile({
              path: file.path,
              source: { kind: 'revision', revision: { kind: 'commit', sha: hash } },
            })
          ).resolves.toEqual({
            success: true,
            data: {
              content: file.path === 'tracked.txt' ? 'before\n' : `content for ${file.path}\n`,
            },
          });
        }
      } finally {
        await cleanup();
      }
    }
  );

  it('preserves quoted paths and line counts in unstaged changes', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await execFileAsync('git', ['config', 'core.quotepath', 'true'], { cwd: repo });
      for (const filePath of quotedPaths) {
        await writeFile(path.join(repo, filePath), 'before\n', 'utf8');
      }
      await execFileAsync('git', ['add', '--', ...quotedPaths], { cwd: repo });
      await execFileAsync('git', ['commit', '-m', 'add quoted paths'], { cwd: repo });
      for (const filePath of quotedPaths) {
        await writeFile(path.join(repo, filePath), 'after\nextra\n', 'utf8');
      }

      const changes = await checkout.getChangedFiles({ kind: 'unstaged' });
      expect(changes).toHaveLength(quotedPaths.length);
      expect(changes).toEqual(
        expect.arrayContaining(
          quotedPaths.map((filePath) => ({
            path: gitPath(filePath),
            status: 'modified',
            additions: 2,
            deletions: 1,
          }))
        )
      );
      for (const change of changes) {
        await expect(
          checkout.getFile({ path: change.path, source: { kind: 'head' } })
        ).resolves.toEqual({ success: true, data: { content: 'before\n' } });
      }
    } finally {
      await cleanup();
    }
  });

  it('preserves quoted paths in conflicted files reported by a failed pull', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });
    try {
      await git('config', 'core.quotepath', 'true');
      await git('config', 'pull.rebase', 'true');
      for (const filePath of quotedPaths) {
        await writeFile(path.join(repo, filePath), 'base\n', 'utf8');
      }
      await git('add', '--', ...quotedPaths);
      await git('commit', '-m', 'add quoted paths');
      await git('branch', 'other');
      for (const filePath of quotedPaths) {
        await writeFile(path.join(repo, filePath), 'main\n', 'utf8');
      }
      await git('commit', '-a', '-m', 'main edits');
      await git('checkout', 'other');
      for (const filePath of quotedPaths) {
        await writeFile(path.join(repo, filePath), 'other\n', 'utf8');
      }
      await git('commit', '-a', '-m', 'other edits');
      await git('checkout', 'main');
      await git('config', 'branch.main.remote', '.');
      await git('config', 'branch.main.merge', 'refs/heads/other');

      const result = await checkout.pull();
      expect(result.success).toBe(false);
      if (result.success) throw new Error('expected pull to conflict');
      expect(result.error.type).toBe('conflict');
      if (result.error.type !== 'conflict') throw new Error('expected a conflict error');
      expect(result.error.conflictedFiles).toHaveLength(quotedPaths.length);
      expect(result.error.conflictedFiles).toEqual(
        expect.arrayContaining(quotedPaths.map((filePath) => gitPath(filePath)))
      );
    } finally {
      await cleanup();
    }
  });

  it('reports a pull that merges into conflicts as a conflict', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });
    const commit = async (content: string) => {
      await writeFile(path.join(repo, 'shared.txt'), content, 'utf8');
      await git('add', '--', 'shared.txt');
      await git('commit', '-m', content.trim());
    };
    try {
      await git('config', 'pull.rebase', 'false');
      await commit('base\n');
      await git('branch', 'other');
      await commit('main\n');
      await git('checkout', 'other');
      await commit('other\n');
      await git('checkout', 'main');
      await git('config', 'branch.main.remote', '.');
      await git('config', 'branch.main.merge', 'refs/heads/other');

      await expect(checkout.pull()).resolves.toMatchObject({
        success: false,
        error: {
          type: 'conflict',
          message: expect.stringContaining('CONFLICT (content): Merge conflict in shared.txt'),
          conflictedFiles: [gitPath('shared.txt')],
        },
      });
    } finally {
      await cleanup();
    }
  });

  it.each<{ label: string; theirs: FileEdits; ours: FileEdits; messages: string[] }>([
    {
      label: 'content',
      theirs: { 'tracked.txt': 'theirs\n' },
      ours: { 'tracked.txt': 'ours\n' },
      messages: ['CONFLICT (content): Merge conflict in tracked.txt'],
    },
    {
      label: 'add/add',
      theirs: { 'new.txt': 'theirs\n' },
      ours: { 'new.txt': 'ours\n' },
      messages: ['CONFLICT (add/add): Merge conflict in new.txt'],
    },
    {
      label: 'modify/delete',
      theirs: { 'tracked.txt': null },
      ours: { 'tracked.txt': 'ours\n' },
      messages: ['CONFLICT (modify/delete): tracked.txt deleted in'],
    },
    {
      label: 'binary',
      theirs: { 'tracked.txt': 'theirs\0' },
      ours: { 'tracked.txt': 'ours\0' },
      messages: ['CONFLICT (content): Merge conflict in tracked.txt'],
    },
    {
      label: 'multi-file',
      theirs: { 'new.txt': 'theirs\n', 'tracked.txt': 'theirs\n' },
      ours: { 'new.txt': 'ours\n', 'tracked.txt': 'ours\n' },
      messages: [
        'CONFLICT (add/add): Merge conflict in new.txt',
        'CONFLICT (content): Merge conflict in tracked.txt',
      ],
    },
  ])(
    'reports the $label conflicts of a merge, not its fetch progress',
    async ({ theirs, ours, messages }) => {
      const { checkout, cleanup } = await makeConflictNamedCheckout(theirs, ours);
      try {
        const result = await checkout.pull();
        expect(result).toMatchObject({
          success: false,
          error: { type: 'conflict', conflictedFiles: Object.keys(ours).map(gitPath) },
        });
        if (result.success || result.error.type !== 'conflict') return;
        for (const message of messages) expect(result.error.message).toContain(message);
        expect(result.error.message).not.toContain('origin/fix/conflict-check');
      } finally {
        await cleanup();
      }
    }
  );

  it.each([
    { rebase: 'true', advice: 'true' },
    { rebase: 'true', advice: 'false' },
    { rebase: 'merges', advice: 'true' },
    { rebase: 'merges', advice: 'false' },
  ])(
    'reports the conflicts of a rebase (pull.rebase=$rebase, advice.mergeConflict=$advice)',
    async ({ rebase, advice }) => {
      const { checkout, git, cleanup } = await makeConflictNamedCheckout(
        { 'tracked.txt': 'theirs\n' },
        { 'tracked.txt': 'ours\n' }
      );
      try {
        await git('config', 'pull.rebase', rebase);
        await git('config', 'advice.mergeConflict', advice);

        const result = await checkout.pull();
        expect(result).toMatchObject({
          success: false,
          error: {
            type: 'conflict',
            message: expect.stringContaining('CONFLICT (content): Merge conflict in tracked.txt'),
            conflictedFiles: [gitPath('tracked.txt')],
          },
        });
        expect(JSON.stringify(result)).not.toContain('origin/fix/conflict-check');
      } finally {
        await cleanup();
      }
    }
  );

  it('reports a pull into an already conflicted checkout as a conflict', async () => {
    const { checkout, cleanup } = await makeConflictNamedCheckout(
      { 'tracked.txt': 'theirs\n' },
      { 'tracked.txt': 'ours\n' }
    );
    try {
      await checkout.pull();

      await expect(checkout.pull()).resolves.toMatchObject({
        success: false,
        error: {
          type: 'conflict',
          message: expect.stringContaining('you have unmerged files'),
          conflictedFiles: [gitPath('tracked.txt')],
        },
      });
    } finally {
      await cleanup();
    }
  });

  it('does not mistake names that mention conflicts for a conflict', async () => {
    const { repo, checkout, git, cleanup } = await makeConflictNamedCheckout({
      'tracked.txt': 'theirs\n',
    });
    try {
      await writeFile(path.join(repo, 'tracked.txt'), 'uncommitted\n', 'utf8');
      await expect(checkout.pull()).resolves.toMatchObject({
        success: false,
        error: { type: 'git_error', message: expect.stringContaining('would be overwritten') },
      });

      await git('commit', '--all', '-m', 'ours');
      await git('config', 'pull.ff', 'only');
      await expect(checkout.pull()).resolves.toMatchObject({
        success: false,
        error: { type: 'git_error', message: expect.stringContaining('fast-forward') },
      });

      await git('branch', '--unset-upstream');
      await expect(checkout.pull()).resolves.toMatchObject({
        success: false,
        error: { type: 'no_upstream' },
      });

      await git('branch', '--set-upstream-to', 'origin/fix/conflict-check');
      await git('remote', 'set-url', 'origin', path.join(repo, 'missing-conflict.git'));
      await expect(checkout.pull()).resolves.toMatchObject({
        success: false,
        error: { type: 'git_error', message: expect.stringContaining('missing-conflict.git') },
      });
    } finally {
      await cleanup();
    }
  });

  it.each([
    { label: 'missing trailing NUL', stdout: 'tracked.txt', expectedFiles: undefined },
    { label: 'single NUL record', stdout: '\0', expectedFiles: undefined },
    { label: 'empty stdout', stdout: '', expectedFiles: undefined },
    {
      label: 'empty record between valid paths',
      stdout: 'a.txt\0\0b.txt\0',
      expectedFiles: [gitPath('a.txt'), gitPath('b.txt')],
    },
    {
      label: 'unparseable path alongside valid path',
      stdout: '../escape.txt\0a.txt\0',
      expectedFiles: [gitPath('a.txt')],
    },
  ])(
    'preserves the PullError when conflicted path output has $label',
    async ({ stdout, expectedFiles }) => {
      const { checkout, cleanup, exec } = await makeCheckout();
      try {
        vi.spyOn(exec, 'exec')
          .mockRejectedValueOnce(
            new ExecError(
              'git',
              ['pull', '--progress'],
              1,
              '',
              'CONFLICT (content): Merge conflict in a.txt'
            )
          )
          .mockResolvedValueOnce({ stdout, stderr: '' });
        const result = await checkout.pull();
        expect(result.success).toBe(false);
        if (result.success) throw new Error('expected pull to fail');
        expect(result.error.type).toBe('conflict');
        if (result.error.type !== 'conflict') throw new Error('expected conflict PullError');
        expect(result.error.conflictedFiles).toEqual(expectedFiles);
      } finally {
        await cleanup();
      }
    }
  );

  it('lists merge commit files against only the first parent', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });
    try {
      await writeFile(path.join(repo, 'deleted file.txt'), 'delete me\n');
      await writeFile(path.join(repo, 'old name.txt'), 'one\ntwo\nthree\nfour\nfive\n');
      await git('add', '.');
      await git('commit', '--amend', '--no-edit');
      await git('checkout', '-b', 'topic');
      await writeFile(path.join(repo, 'added café file.txt'), 'from topic\n');
      await writeFile(path.join(repo, 'tracked.txt'), 'after\nextra\n');
      await git('rm', 'deleted file.txt');
      await git('mv', 'old name.txt', 'new name.txt');
      await git('add', '.');
      await git('commit', '-m', 'topic changes');
      await git('checkout', 'main');
      await writeFile(path.join(repo, 'main only.txt'), 'first parent change\n');
      await git('add', '.');
      await git('commit', '-m', 'main changes');
      await git('merge', '--no-ff', 'topic', '-m', 'merge topic');
      const { stdout: mergeHash } = await git('rev-parse', 'HEAD');
      await expect(checkout.getCommitFiles(mergeHash.trim())).resolves.toEqual([
        { path: gitPath('added café file.txt'), status: 'added', additions: 1, deletions: 0 },
        { path: gitPath('deleted file.txt'), status: 'deleted', additions: 0, deletions: 1 },
        { path: gitPath('new name.txt'), status: 'added', additions: 5, deletions: 0 },
        { path: gitPath('old name.txt'), status: 'deleted', additions: 0, deletions: 5 },
        { path: gitPath('tracked.txt'), status: 'modified', additions: 2, deletions: 1 },
      ]);
    } finally {
      await cleanup();
    }
  });

  it('returns no files for a merge with an empty first-parent diff', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });
    try {
      await git('checkout', '-b', 'topic');
      await writeFile(path.join(repo, 'topic.txt'), 'second parent change\n');
      await git('add', '.');
      await git('commit', '-m', 'topic changes');
      await git('checkout', 'main');
      await git('merge', '--no-ff', '-s', 'ours', 'topic', '-m', 'keep first parent tree');
      const { stdout: mergeHash } = await git('rev-parse', 'HEAD');
      await expect(checkout.getCommitFiles(mergeHash.trim())).resolves.toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it('does not treat a shallow commit with an unavailable parent as a root', async () => {
    const repo = await makeRepo();
    try {
      await writeFile(path.join(repo, 'tracked.txt'), 'after\n');
      await execFileAsync('git', ['commit', '-am', 'modify tracked file'], { cwd: repo });
      const shallowRepo = path.join(repo, 'shallow');
      await execFileAsync('git', ['clone', '--depth=1', pathToFileURL(repo).href, shallowRepo]);
      const { checkout } = await makeCheckout(shallowRepo);
      const { stdout: hash } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: shallowRepo,
      });

      await expect(checkout.getCommitFiles(hash.trim())).rejects.toThrow();
    } finally {
      await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'uses the exact destination path and line counts for an edited rename',
    async () => {
      const { repo, checkout, cleanup } = await makeCheckout();
      const oldPath = 'old café {before => after}.txt';
      const newPath = 'new café {before => after}.txt';
      try {
        await execFileAsync('git', ['config', 'core.quotepath', 'true'], { cwd: repo });
        await execFileAsync('git', ['config', 'diff.renames', 'true'], { cwd: repo });
        await writeFile(path.join(repo, oldPath), 'one\ntwo\nthree\nfour\nfive\n', 'utf8');
        await execFileAsync('git', ['add', '--', oldPath], { cwd: repo });
        await execFileAsync('git', ['commit', '-m', 'add rename source'], { cwd: repo });
        await rename(path.join(repo, oldPath), path.join(repo, newPath));
        await writeFile(path.join(repo, newPath), 'one\ntwo\nthree\nfour\nchanged\n', 'utf8');
        await execFileAsync('git', ['add', '-A'], { cwd: repo });

        const changes = await checkout.getChangedFiles({ kind: 'staged' });
        expect(changes).toEqual([
          { path: gitPath(newPath), status: 'renamed', additions: 1, deletions: 1 },
        ]);
        await expect(
          checkout.getFile({ path: changes[0].path, source: { kind: 'index' } })
        ).resolves.toEqual({
          success: true,
          data: { content: 'one\ntwo\nthree\nfour\nchanged\n' },
        });
      } finally {
        await cleanup();
      }
    }
  );

  it('reads one-shot file content for head, index, and revision sources', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'tracked.txt'), 'staged\n', 'utf8');
      await checkout.stage(['tracked.txt']);

      await expect(
        checkout.getFile({ path: gitPath('tracked.txt'), source: { kind: 'head' } })
      ).resolves.toEqual({ success: true, data: { content: 'before\n' } });
      await expect(
        checkout.getFile({ path: gitPath('tracked.txt'), source: { kind: 'index' } })
      ).resolves.toEqual({ success: true, data: { content: 'staged\n' } });
      await expect(
        checkout.getFile({
          path: gitPath('tracked.txt'),
          source: {
            kind: 'revision',
            revision: { kind: 'branch', branch: { type: 'local', branch: 'main' } },
          },
        })
      ).resolves.toEqual({ success: true, data: { content: 'before\n' } });

      await expect(
        checkout.getFile({ path: gitPath('missing.txt'), source: { kind: 'head' } })
      ).resolves.toEqual({ success: true, data: { content: null } });
      await expect(
        checkout.getFile({ path: gitPath('missing.txt'), source: { kind: 'index' } })
      ).resolves.toEqual({ success: true, data: { content: null } });

      await writeFile(path.join(repo, 'binary.bin'), Buffer.from([0, 1, 2]));
      await checkout.stage(['binary.bin']);
      await expect(
        checkout.getFile({ path: gitPath('binary.bin'), source: { kind: 'index' } })
      ).resolves.toMatchObject({ success: false, error: { type: 'git_error' } });
    } finally {
      await cleanup();
    }
  });

  it('reads log, single commits, commit files, and blame', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'tracked.txt'), 'after\n', 'utf8');
      await checkout.stageAll();
      const commitResult = await checkout.commit('second commit');
      if (!commitResult.success) throw new Error('commit failed');

      const log = await checkout.getLog();
      expect(log.commits).toHaveLength(2);
      expect(log.totalCount).toBe(2);
      expect(log.commits[0]).toMatchObject({ subject: 'second commit', isPushed: false });

      const commit = await checkout.getCommit(commitResult.data.hash);
      expect(commit).toMatchObject({ hash: commitResult.data.hash, subject: 'second commit' });
      await expect(checkout.getCommit('0'.repeat(40))).resolves.toBeNull();

      const files = await checkout.getCommitFiles(commitResult.data.hash);
      expect(files).toEqual([
        expect.objectContaining({
          path: gitPath('tracked.txt'),
          additions: 1,
          deletions: 1,
        }),
      ]);

      const blameResult = await checkout.blame('tracked.txt');
      expect(blameResult.success).toBe(true);
      if (!blameResult.success) throw new Error('blame failed');
      expect(blameResult.data.hunks).toEqual([
        expect.objectContaining({
          oid: commitResult.data.hash,
          author: 'Test User',
          authorEmail: 'test@example.com',
          summary: 'second commit',
          startLine: 1,
          lineCount: 1,
        }),
      ]);
    } finally {
      await cleanup();
    }
  });

  it('keeps log records intact when commit messages contain control characters', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      const author = 'Control \u001f Author \t \u0007 \u001b[31m';
      const subject = 'subject with \u001f separator \u001b[31mred\u001b[0m';
      const body = 'body with \u001e record break\n\nand a second line\t\r\u0007';
      await execFileAsync('git', ['config', 'user.name', author], { cwd: repo });
      await writeFile(path.join(repo, 'control.txt'), 'payload\n', 'utf8');
      await checkout.stageAll();
      const commitResult = await checkout.commit(`${subject}\n\n${body}`, { noVerify: true });
      if (!commitResult.success) throw new Error('commit failed');
      await execFileAsync('git', ['tag', 'control-tag', commitResult.data.hash], { cwd: repo });

      await execFileAsync('git', ['commit', '--allow-empty', '--allow-empty-message', '-m', ''], {
        cwd: repo,
      });
      const { stdout: emptyHash } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: repo,
      });
      const emptyCommitHash = emptyHash.trim();

      await expect(checkout.getLog({ limit: 1 })).resolves.toMatchObject({
        totalCount: 3,
        commits: [{ hash: emptyCommitHash, subject: '', body: '', tags: [] }],
      });
      await expect(checkout.getLog({ limit: 1, skip: 1 })).resolves.toMatchObject({
        commits: [
          {
            hash: commitResult.data.hash,
            subject,
            body,
            author,
            tags: ['control-tag'],
          },
        ],
      });
      await expect(checkout.getLog({ limit: 1, skip: 2 })).resolves.toMatchObject({
        commits: [{ subject: 'init' }],
      });

      const commit = await checkout.getCommit(commitResult.data.hash);
      expect(commit).toMatchObject({
        hash: commitResult.data.hash,
        subject,
        body,
        author,
        tags: ['control-tag'],
      });
      await expect(checkout.getCommit(emptyCommitHash)).resolves.toMatchObject({
        hash: emptyCommitHash,
        subject: '',
        tags: [],
      });
    } finally {
      await cleanup();
    }
  });

  it('decodes log output as UTF-8 despite repository encoding settings', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'utf16.txt'), 'utf16\n', 'utf8');
      await checkout.stageAll();
      const utf16Commit = await checkout.commit('UTF-16 config café');
      if (!utf16Commit.success) throw new Error('UTF-16 commit failed');
      await execFileAsync('git', ['config', 'i18n.logOutputEncoding', 'UTF-16LE'], { cwd: repo });
      await expect(checkout.getLog({ limit: 1 })).resolves.toMatchObject({
        commits: [{ subject: 'UTF-16 config café' }],
      });
      await expect(checkout.getCommit(utf16Commit.data.hash)).resolves.toMatchObject({
        subject: 'UTF-16 config café',
      });

      await execFileAsync('git', ['config', '--unset', 'i18n.logOutputEncoding'], { cwd: repo });
      await execFileAsync('git', ['config', 'i18n.commitEncoding', 'ISO-8859-1'], { cwd: repo });
      const { stdout: tree } = await execFileAsync('git', ['rev-parse', 'HEAD^{tree}'], {
        cwd: repo,
      });
      const { stdout: parent } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo });
      const latinSubject = 'ISO-8859-1 commit café';
      const latinCommitObject = Buffer.concat([
        Buffer.from(
          `tree ${tree.trim()}\nparent ${parent.trim()}\nauthor Test User <test@example.com> 1700000000 +0000\ncommitter Test User <test@example.com> 1700000000 +0000\nencoding ISO-8859-1\n\n`,
          'utf8'
        ),
        Buffer.from(latinSubject, 'latin1'),
        Buffer.from('\n', 'utf8'),
      ]);
      await writeFile(path.join(repo, 'latin-commit'), latinCommitObject);
      const { stdout: latinHash } = await execFileAsync(
        'git',
        ['hash-object', '-t', 'commit', '-w', 'latin-commit'],
        { cwd: repo }
      );
      await execFileAsync('git', ['update-ref', 'refs/heads/main', latinHash.trim()], {
        cwd: repo,
      });
      await expect(checkout.getLog({ limit: 1 })).resolves.toMatchObject({
        commits: [{ subject: latinSubject }],
      });
      await expect(checkout.getCommit(latinHash.trim())).resolves.toMatchObject({
        subject: latinSubject,
      });
    } finally {
      await cleanup();
    }
  });

  it('rejects option-like commit revisions', async () => {
    const { checkout, cleanup } = await makeCheckout();
    try {
      await expect(
        checkout.getLog({
          base: { kind: 'commit', sha: '--output=/tmp/evil' },
          head: { kind: 'commit', sha: 'HEAD' },
        })
      ).rejects.toThrow("Invalid git revision: unsafe revision '--output=/tmp/evil'");
      await expect(checkout.getCommit('--output=/tmp/evil')).rejects.toThrow(
        "Invalid git revision: unsafe revision '--output=/tmp/evil'"
      );
      await expect(checkout.getCommitFiles('--output=/tmp/evil')).rejects.toThrow(
        "Invalid git revision: unsafe revision '--output=/tmp/evil'"
      );
    } finally {
      await cleanup();
    }
  });

  it('rejects option-like blame revisions before invoking Git', async () => {
    const { checkout, cleanup } = await makeCheckout();
    try {
      await expect(checkout.blame('tracked.txt', '--contents=/etc/passwd')).resolves.toEqual({
        success: false,
        error: {
          type: 'git_error',
          message: "Invalid git revision: unsafe revision '--contents=/etc/passwd'",
        },
      });
    } finally {
      await cleanup();
    }
  });

  it('reads 64-character hashes from SHA-256 repositories', async () => {
    const repo = await mkdtemp(path.join(tmpdir(), 'emdash-git-checkout-sha256-'));
    await execFileAsync('git', ['init', '--object-format=sha256', '-b', 'main'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repo });
    await writeFile(path.join(repo, 'tracked.txt'), 'sha256\n', 'utf8');
    await execFileAsync('git', ['add', 'tracked.txt'], { cwd: repo });
    await execFileAsync('git', ['commit', '-m', 'sha256 commit'], { cwd: repo });
    const { checkout, cleanup } = await makeCheckout(repo);
    try {
      const log = await checkout.getLog();
      expect(log.commits[0]?.hash).toMatch(/^[0-9a-f]{64}$/u);
      await expect(checkout.getCommit(log.commits[0]!.hash)).resolves.toMatchObject({
        hash: log.commits[0]!.hash,
      });
      const blameResult = await checkout.blame('tracked.txt');
      expect(blameResult.success).toBe(true);
      if (!blameResult.success) throw new Error('blame failed');
      expect(blameResult.data.hunks).toEqual([
        expect.objectContaining({
          oid: log.commits[0]!.hash,
          author: 'Test User',
          authorEmail: 'test@example.com',
          summary: 'sha256 commit',
          startLine: 1,
          lineCount: 1,
        }),
      ]);
    } finally {
      await cleanup();
    }
  });

  it('does not ask Git to verify signatures while reading signed-looking commits', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      const { stdout: treeOutput } = await execFileAsync('git', ['rev-parse', 'HEAD^{tree}'], {
        cwd: repo,
      });
      const { stdout: parentOutput } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
        cwd: repo,
      });
      const commitObject = [
        `tree ${treeOutput.trim()}`,
        `parent ${parentOutput.trim()}`,
        'author Test User <test@example.com> 1700000000 +0000',
        'committer Test User <test@example.com> 1700000000 +0000',
        'gpgsig -----BEGIN PGP SIGNATURE-----',
        ' dummy signature',
        ' -----END PGP SIGNATURE-----',
        '',
        'signed-looking commit',
        '',
      ].join('\n');
      await writeFile(path.join(repo, 'signed-commit.txt'), commitObject, 'utf8');
      const { stdout: signedHash } = await execFileAsync(
        'git',
        ['hash-object', '-t', 'commit', '-w', 'signed-commit.txt'],
        { cwd: repo }
      );
      await execFileAsync('git', ['update-ref', 'refs/heads/main', signedHash.trim()], {
        cwd: repo,
      });
      await execFileAsync('git', ['config', 'log.showSignature', 'true'], { cwd: repo });

      await expect(checkout.getLog({ limit: 1 })).resolves.toMatchObject({
        commits: [{ subject: 'signed-looking commit' }],
      });
      await expect(checkout.getCommit(signedHash.trim())).resolves.toMatchObject({
        subject: 'signed-looking commit',
      });
    } finally {
      await cleanup();
    }
  });

  it('classifies live Git file content as text, binary, or missing', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await expect(
        checkout.getFileContent({ path: gitPath('tracked.txt'), source: { kind: 'head' } })
      ).resolves.toMatchObject({
        kind: 'text',
        content: 'before\n',
        oid: expect.stringMatching(/^[0-9a-f]{40}$/u),
      });
      await expect(
        checkout.getFileContent({ path: gitPath('missing.txt'), source: { kind: 'head' } })
      ).resolves.toEqual({
        kind: 'missing',
        path: 'missing.txt',
        source: { kind: 'head' },
      });

      await writeFile(path.join(repo, 'binary.bin'), Buffer.from([0, 1, 2]));
      await execFileAsync('git', ['add', 'binary.bin'], { cwd: repo });
      await expect(
        checkout.getFileContent({ path: gitPath('binary.bin'), source: { kind: 'index' } })
      ).resolves.toMatchObject({ kind: 'binary', byteSize: 3 });
    } finally {
      await cleanup();
    }
  });

  it('reverts working-tree changes and cleans untracked files', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'tracked.txt'), 'dirty\n', 'utf8');
      await writeFile(path.join(repo, 'junk.txt'), 'junk\n', 'utf8');
      const revertResult = await checkout.revertAll();
      expect(revertResult.success).toBe(true);
      const model = okStatus(await checkout.getStatus());
      expect(model.entries).toEqual({});
    } finally {
      await cleanup();
    }
  });

  it('keeps staged changes when it reverts everything else', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'tracked.txt'), 'staged\n', 'utf8');
      await writeFile(path.join(repo, 'new.txt'), 'staged\n', 'utf8');
      await execFileAsync('git', ['add', '-A'], { cwd: repo });
      await writeFile(path.join(repo, 'tracked.txt'), 'dirty\n', 'utf8');
      await rm(path.join(repo, 'new.txt'));
      await writeFile(path.join(repo, 'junk.txt'), 'junk\n', 'utf8');

      expect((await checkout.revertAll()).success).toBe(true);

      await expect(readFile(path.join(repo, 'tracked.txt'), 'utf8')).resolves.toBe('staged\n');
      await expect(readFile(path.join(repo, 'new.txt'), 'utf8')).resolves.toBe('staged\n');
      expect(okStatus(await checkout.getStatus()).entries).toEqual({
        'tracked.txt': expect.objectContaining({ index: 'modified', worktree: 'unmodified' }),
        'new.txt': expect.objectContaining({ index: 'added', worktree: 'unmodified' }),
      });
    } finally {
      await cleanup();
    }
  });

  it('restores a file whose deletion is staged while it is still on disk', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      // Leaves the index empty, so there is no tracked file to check out either.
      await execFileAsync('git', ['rm', '-r', '--cached', '.'], { cwd: repo });
      await writeFile(path.join(repo, 'tracked.txt'), 'dirty\n', 'utf8');

      expect((await checkout.revertAll()).success).toBe(true);

      await expect(readFile(path.join(repo, 'tracked.txt'), 'utf8')).resolves.toBe('before\n');
      expect(okStatus(await checkout.getStatus()).entries).toEqual({});
    } finally {
      await cleanup();
    }
  });

  it('resets a checkout with unresolved conflicts to HEAD', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    const git = (...args: string[]) => execFileAsync('git', args, { cwd: repo });
    try {
      await git('checkout', '-b', 'other');
      await writeFile(path.join(repo, 'tracked.txt'), 'theirs\n', 'utf8');
      await git('commit', '-am', 'theirs');
      await git('checkout', '-');
      await writeFile(path.join(repo, 'tracked.txt'), 'ours\n', 'utf8');
      await git('commit', '-am', 'ours');
      await expect(git('merge', 'other')).rejects.toThrow();

      expect((await checkout.revertAll()).success).toBe(true);

      await expect(readFile(path.join(repo, 'tracked.txt'), 'utf8')).resolves.toBe('ours\n');
      expect(okStatus(await checkout.getStatus())).toMatchObject({
        entries: {},
        operation: 'none',
      });
    } finally {
      await cleanup();
    }
  });

  it('unstages everything in a checkout that has a file called HEAD', async () => {
    const { repo, checkout, cleanup } = await makeCheckout();
    try {
      await writeFile(path.join(repo, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      await execFileAsync('git', ['add', 'HEAD'], { cwd: repo });
      await execFileAsync('git', ['commit', '-m', 'add HEAD'], { cwd: repo });
      await writeFile(path.join(repo, 'tracked.txt'), 'staged\n', 'utf8');
      await execFileAsync('git', ['add', 'tracked.txt'], { cwd: repo });

      expect(await checkout.unstageAll()).toEqual({ success: true, data: undefined });

      // Nothing is staged, and neither committed file was dropped from the index.
      expect(okStatus(await checkout.getStatus()).entries).toEqual({
        'tracked.txt': expect.objectContaining({ index: 'unmodified', worktree: 'modified' }),
      });
      await expect(readFile(path.join(repo, 'tracked.txt'), 'utf8')).resolves.toBe('staged\n');
    } finally {
      await cleanup();
    }
  });

  describe.skipIf(process.platform === 'win32')('file names that start with backslashes', () => {
    const root = '\\\\leading-slashes.txt';
    const nested = 'sub/\\\\nested.txt';

    it('stages, unstages, diffs, reverts and commits them', async () => {
      const { repo, checkout, cleanup } = await makeCheckout();
      const stagedFiles = async () =>
        (await checkout.getChangedFiles({ kind: 'staged' })).map((change) => change.path).sort();
      try {
        await execFileAsync('mkdir', ['sub'], { cwd: repo });
        await writeFile(path.join(repo, root), 'one\n', 'utf8');
        await writeFile(path.join(repo, nested), 'one\ntwo\n', 'utf8');
        expect(okStatus(await checkout.getStatus()).entries).toEqual({
          [root]: expect.objectContaining({ index: 'untracked' }),
          [nested]: expect.objectContaining({ index: 'untracked' }),
        });

        expect((await checkout.stage([root, nested])).success).toBe(true);
        await expect(stagedFiles()).resolves.toEqual([root, nested].sort());
        expect((await checkout.unstage([nested])).success).toBe(true);
        await expect(stagedFiles()).resolves.toEqual([root]);
        expect((await checkout.stage([nested])).success).toBe(true);

        await expect(
          checkout.getFile({ path: gitPath(nested), source: { kind: 'index' } })
        ).resolves.toEqual({ success: true, data: { content: 'one\ntwo\n' } });
        await writeFile(path.join(repo, root), 'two\n', 'utf8');
        await expect(checkout.getChangedFiles({ kind: 'unstaged' })).resolves.toEqual([
          { path: root, status: 'modified', additions: 1, deletions: 1 },
        ]);
        expect((await checkout.revert([root])).success).toBe(true);
        await expect(readFile(path.join(repo, root), 'utf8')).resolves.toBe('one\n');

        const commit = await checkout.commit('add backslash names');
        if (!commit.success) throw new Error('commit failed');
        const files = await checkout.getCommitFiles(commit.data.hash);
        expect(files.map((file) => file.path).sort()).toEqual([root, nested].sort());
        expect(okStatus(await checkout.getStatus()).entries).toEqual({});
      } finally {
        await cleanup();
      }
    });

    it('unstages both names of a rename', async () => {
      const { repo, checkout, cleanup } = await makeCheckout();
      try {
        await writeFile(path.join(repo, '\\\\old.txt'), 'one\ntwo\nthree\n', 'utf8');
        await execFileAsync('git', ['add', '-A'], { cwd: repo });
        await execFileAsync('git', ['commit', '-m', 'old'], { cwd: repo });
        await execFileAsync('git', ['mv', '\\\\old.txt', root], { cwd: repo });

        expect((await checkout.unstage([root])).success).toBe(true);

        await expect(checkout.getChangedFiles({ kind: 'staged' })).resolves.toEqual([]);
        expect(okStatus(await checkout.getStatus()).entries).toEqual({
          '\\\\old.txt': expect.objectContaining({ worktree: 'deleted' }),
          [root]: expect.objectContaining({ index: 'untracked' }),
        });
      } finally {
        await cleanup();
      }
    });
  });

  // `[id].tsx` (a Next.js dynamic route) is also a pathspec glob that matches `i.tsx`.
  describe.skipIf(process.platform === 'win32')('file names with glob characters', () => {
    async function makeGlobCheckout() {
      const made = await makeCheckout();
      const { repo } = made;
      await writeFile(path.join(repo, 'i.tsx'), 'one\n', 'utf8');
      await writeFile(path.join(repo, '[id].tsx'), 'one\n', 'utf8');
      await execFileAsync('git', ['add', '-A'], { cwd: repo });
      await execFileAsync('git', ['commit', '-m', 'add routes'], { cwd: repo });
      await writeFile(path.join(repo, 'i.tsx'), 'unsaved work\n', 'utf8');
      await writeFile(path.join(repo, '[id].tsx'), 'two\n', 'utf8');
      const stagedFiles = async () => {
        const { stdout } = await execFileAsync('git', ['diff', '--cached', '--name-only'], {
          cwd: repo,
        });
        return stdout.split('\n').filter(Boolean);
      };
      return { ...made, stagedFiles };
    }

    it('reverts only the named tracked file', async () => {
      const { repo, checkout, cleanup } = await makeGlobCheckout();
      try {
        const result = await checkout.revert(['[id].tsx']);

        expect(result.success).toBe(true);
        await expect(readFile(path.join(repo, 'i.tsx'), 'utf8')).resolves.toBe('unsaved work\n');
        await expect(readFile(path.join(repo, '[id].tsx'), 'utf8')).resolves.toBe('one\n');
      } finally {
        await cleanup();
      }
    });

    it('reverts only the named file when its deletion is staged', async () => {
      const { repo, checkout, cleanup } = await makeGlobCheckout();
      try {
        await execFileAsync('git', ['rm', '-f', '--', ':(literal)[id].tsx'], { cwd: repo });

        const result = await checkout.revert(['[id].tsx']);

        expect(result.success).toBe(true);
        await expect(readFile(path.join(repo, 'i.tsx'), 'utf8')).resolves.toBe('unsaved work\n');
        await expect(readFile(path.join(repo, '[id].tsx'), 'utf8')).resolves.toBe('one\n');
      } finally {
        await cleanup();
      }
    });

    it('removes only the named untracked file', async () => {
      const { repo, checkout, cleanup } = await makeGlobCheckout();
      try {
        await writeFile(path.join(repo, '[ab].tsx'), 'new\n', 'utf8');
        await writeFile(path.join(repo, 'a.tsx'), 'also new\n', 'utf8');

        const result = await checkout.revert(['[ab].tsx']);

        expect(result.success).toBe(true);
        await expect(readFile(path.join(repo, 'a.tsx'), 'utf8')).resolves.toBe('also new\n');
        await expect(access(path.join(repo, '[ab].tsx'))).rejects.toThrow();
      } finally {
        await cleanup();
      }
    });

    it('stages only the named file', async () => {
      const { checkout, stagedFiles, cleanup } = await makeGlobCheckout();
      try {
        const result = await checkout.stage(['[id].tsx']);

        expect(result.success).toBe(true);
        await expect(stagedFiles()).resolves.toEqual(['[id].tsx']);
      } finally {
        await cleanup();
      }
    });

    it('unstages only the named file', async () => {
      const { repo, checkout, stagedFiles, cleanup } = await makeGlobCheckout();
      try {
        await execFileAsync('git', ['add', '-A'], { cwd: repo });

        const result = await checkout.unstage(['[id].tsx']);

        expect(result.success).toBe(true);
        await expect(stagedFiles()).resolves.toEqual(['i.tsx']);
      } finally {
        await cleanup();
      }
    });
  });
});
