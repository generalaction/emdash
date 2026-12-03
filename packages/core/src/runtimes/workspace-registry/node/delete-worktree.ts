import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ExecError, type BoundExec } from '#services/exec/api';
import type { RegistryGitContext } from './git-context';
import { validateWorktreePath } from './worktree-path-safety';

export type DeleteWorktreeExecution = {
  /** The owning runtime's git context — budget slots and the per-worktree writer lock. */
  git: RegistryGitContext;
  repositoryPath: string;
  worktreePath: string;
  deleteBranch: boolean;
  /** Fallback branch name when the worktree is already gone from disk. */
  branchHint: string | null;
  /** The registry created this worktree (not adopted or registered from an existing path). */
  createdByRegistry: boolean;
};

/**
 * The failure class is host-decided here, where the failure is understood (ADR 0006):
 * 'terminal' for structural refusals an identical retry cannot fix (path safety),
 * 'transient' for environmental git/filesystem failures a later sweep may clear.
 */
export type DeleteWorktreeExecutionResult =
  | { status: 'succeeded' }
  | { status: 'failed'; class: 'transient' | 'terminal'; message: string };

/**
 * Force-removes the worktree artifact (and optionally its branch). No dirty/unpushed
 * refusals by design — informed confirmation happens client-side from mirror
 * observations; the host executes what it is told. Path safety still applies: only
 * worktrees owned by the parent repository are removable.
 */
export async function executeDeleteWorktree(
  execution: DeleteWorktreeExecution
): Promise<DeleteWorktreeExecutionResult> {
  // Interactive tier: a user-initiated delete never waits behind background work.
  const exec = execution.git.exec(execution.repositoryPath, {
    tier: 'activation',
    repository: execution.repositoryPath,
  });

  const safe = await validateWorktreePath({
    repoPath: execution.repositoryPath,
    targetPath: execution.worktreePath,
    mutation: 'remove',
  });
  // A removal that failed part-way leaves a directory git no longer knows (see
  // `isLeftoverWorktree`); only a worktree the registry created may be finished that way.
  if (!safe.success && !execution.createdByRegistry) {
    return { status: 'failed', class: 'terminal', message: safe.error.message };
  }

  const branch = execution.deleteBranch
    ? ((await currentBranch(execution.git, execution.worktreePath)) ?? execution.branchHint)
    : null;

  // The writer lock (spec: git concurrency model): removal mutates this worktree's
  // checkout, so probes of it wait rather than observing a half-removed tree.
  const removal = await execution.git.locks.withWriter(
    execution.worktreePath,
    async (): Promise<DeleteWorktreeExecutionResult | null> => {
      if (!safe.success) {
        if (!(await isLeftoverWorktree(exec, execution.repositoryPath, execution.worktreePath))) {
          return { status: 'failed', class: 'terminal', message: safe.error.message };
        }
        try {
          // Checked immediately before; `fs.rm` unlinks symlinks inside and never follows them.
          await fs.rm(execution.worktreePath, { recursive: true });
        } catch (error) {
          return {
            status: 'failed',
            class: 'transient',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      } else if (await pathExists(execution.worktreePath)) {
        try {
          await exec.exec(['worktree', 'remove', '--force', execution.worktreePath]);
        } catch (error) {
          return {
            status: 'failed',
            class: 'transient',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
      // Clears leftover admin data for worktrees whose directory vanished out-of-band.
      await exec.exec(['worktree', 'prune']).catch(() => undefined);
      return null;
    }
  );
  if (removal !== null) return removal;

  if (branch) {
    try {
      await exec.exec(['branch', '-D', '--', branch]);
    } catch (error) {
      // A branch that is already gone satisfies the request. Git says so on stderr; the
      // error's message is redacted and truncated for sharing.
      if (!(error instanceof ExecError && /not found/iu.test(error.stderr))) {
        return {
          status: 'failed',
          class: 'transient',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }

  return { status: 'succeeded' };
}

async function currentBranch(
  git: RegistryGitContext,
  worktreePath: string
): Promise<string | null> {
  try {
    const result = await git.exec(worktreePath).exec(['branch', '--show-current']);
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * A directory a failed `git worktree remove` left behind: git already deleted the worktree's
 * admin entry, so the directory is no longer a worktree and plain path validation refuses it.
 * True only when the directory is a real directory (not a link) at exactly this path, its
 * `.git` is a regular file naming `<this repository's real common dir>/worktrees/<entry>`,
 * that entry does not exist, and `git worktree list` does not list the directory.
 */
export async function isLeftoverWorktree(
  exec: BoundExec,
  repositoryPath: string,
  worktreePath: string
): Promise<boolean> {
  try {
    const stat = await fs.lstat(worktreePath);
    if (!stat.isDirectory() || (await fs.realpath(worktreePath)) !== worktreePath) return false;
    const dotGit = path.join(worktreePath, '.git');
    if (!(await fs.lstat(dotGit)).isFile()) return false;
    const gitdir = /^gitdir: (.+)$/u.exec((await fs.readFile(dotGit, 'utf8')).trim())?.[1];
    if (gitdir === undefined) return false;
    const adminEntry = path.resolve(worktreePath, gitdir);
    const commonDir = (
      await exec.exec(['rev-parse', '--path-format=absolute', '--git-common-dir'])
    ).stdout.trim();
    const worktreesDir = path.join(await fs.realpath(commonDir), 'worktrees');
    const adminParent = await fs.realpath(path.dirname(adminEntry)).catch(() => null);
    if ((adminParent ?? path.dirname(adminEntry)) !== worktreesDir) return false;
    if (await pathExists(adminEntry)) return false;
    const listed = (await exec.exec(['worktree', 'list', '--porcelain', '-z'])).stdout
      .split('\0')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length));
    const realListed = await Promise.all(listed.map((p) => fs.realpath(p).catch(() => p)));
    return (
      !realListed.includes(worktreePath) && (await fs.realpath(repositoryPath)) !== worktreePath
    );
  } catch {
    return false;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}
