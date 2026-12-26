import { promises as fs } from 'node:fs';
import path from 'node:path';
import { nativePathIdentityKey } from '#primitives/path/api';
import { ExecError } from '#services/exec/api';
import type { RegistryGitContext } from './git-context';
import { realpathSafe } from './inspect-path';
import { validateWorktreePath } from './worktree-path-safety';

export type DeleteWorktreeExecution = {
  /** The owning runtime's git context — budget slots and the per-worktree writer lock. */
  git: RegistryGitContext;
  repositoryPath: string;
  worktreePath: string;
  /**
   * The branch to delete with the worktree, or null to keep every branch. Always the branch the
   * worktree was created with: whatever is checked out now may be somebody else's work.
   */
  branchToDelete: string | null;
  /** The registry created this worktree (see `isCreatedByRegistry`). */
  createdByRegistry: boolean;
  /** The record's git admin name, when the registry has observed it. */
  gitAdminName?: string | null;
  /**
   * The branch of a creation that never finished. Only such a record can hold a path that went
   * through a link from the start: a finished creation stores the resolved one.
   */
  unfinishedBranch?: string | null;
  /** Every other registered workspace path, and the other repositories, on this host. */
  otherWorkspacePaths?: readonly string[];
  otherRepositoryPaths?: readonly string[];
};

/** Only `createWorktree` writes `creation`; registered and adopted records have none. */
export function isCreatedByRegistry(record: {
  origin: string;
  creation: unknown;
  lastCreateOutcome: { status: string } | null;
}): boolean {
  return (
    record.origin === 'registered' &&
    record.creation !== null &&
    record.lastCreateOutcome?.status === 'succeeded'
  );
}

/** A leftover with more entries than this is refused rather than scanned without end. */
export const LEFTOVER_SCAN_LIMIT = 2_000_000;

/**
 * The failure class is host-decided here, where the failure is understood (ADR 0006):
 * 'terminal' for structural refusals an identical retry cannot fix (path safety),
 * 'transient' for environmental git/filesystem failures a later sweep may clear.
 */
export type DeleteWorktreeExecutionResult =
  | { status: 'succeeded' }
  | { status: 'failed'; class: 'transient' | 'terminal'; message: string };

/**
 * Why the worktree now at a record's path must not be treated as that record's, or null when it
 * may be. A path that came to pass through a link can lead to a sibling worktree, which the
 * repository check accepts; the admin name git keeps for each worktree tells the two apart.
 * A record that never learned its admin name is matched by the path git recorded for the
 * worktree, or by the branch of its unfinished creation below a linked directory.
 * Checked before the teardown script runs there as well as before the removal.
 */
export async function replacedWorktreeRefusal(
  execution: Pick<
    DeleteWorktreeExecution,
    'git' | 'worktreePath' | 'gitAdminName' | 'unfinishedBranch'
  >
): Promise<string | null> {
  const target = execution.worktreePath;
  const real = await realpathSafe(target);
  if (nativePathIdentityKey(real) === nativePathIdentityKey(target)) return null;
  const found = await worktreeAt(execution.git, target);
  const same =
    found !== null &&
    (execution.gitAdminName != null
      ? found.adminName === execution.gitAdminName
      : nativePathIdentityKey(found.recordedPath) === nativePathIdentityKey(target) ||
        (execution.unfinishedBranch != null &&
          found.branch === execution.unfinishedBranch &&
          !(await fs.lstat(target)).isSymbolicLink()));
  if (same) return null;
  return (
    `Refusing to remove ${target}: it now leads through a link to ${real}, which is not the ` +
    'worktree this workspace was created for. Remove the link, then delete the workspace again.'
  );
}

async function worktreeAt(
  git: RegistryGitContext,
  target: string
): Promise<{ adminName: string; recordedPath: string; branch: string } | null> {
  try {
    const exec = git.exec(target);
    const adminDir = (
      await exec.exec(['rev-parse', '--path-format=absolute', '--git-dir'])
    ).stdout.trim();
    // Names the worktree's .git file; relative to the admin entry with worktree.useRelativePaths.
    const dotGit = (await fs.readFile(path.join(adminDir, 'gitdir'), 'utf8')).trim();
    return {
      adminName: path.basename(adminDir),
      recordedPath: path.dirname(path.resolve(adminDir, dotGit)),
      branch: (await exec.exec(['branch', '--show-current'])).stdout.trim(),
    };
  } catch {
    return null;
  }
}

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

  let safe: Awaited<ReturnType<typeof validateWorktreePath>>;
  try {
    const replaced = await replacedWorktreeRefusal(execution);
    if (replaced !== null) return { status: 'failed', class: 'terminal', message: replaced };
    safe = await validateWorktreePath({
      repoPath: execution.repositoryPath,
      targetPath: execution.worktreePath,
      mutation: 'remove',
    });
  } catch (error) {
    return {
      status: 'failed',
      class: 'transient',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  // A removal that failed part-way leaves a directory git no longer knows (see
  // `leftoverRemovalRefusal`); only a worktree the registry created may be finished that way.
  if (!safe.success && !execution.createdByRegistry) {
    return { status: 'failed', class: 'terminal', message: safe.error.message };
  }

  // The writer lock (spec: git concurrency model): removal mutates this worktree's
  // checkout, so probes of it wait rather than observing a half-removed tree.
  const removal = await execution.git.locks.withWriter(
    execution.worktreePath,
    async (): Promise<DeleteWorktreeExecutionResult | null> => {
      if (!safe.success) {
        const refusal = await leftoverRemovalRefusal(execution);
        if (refusal !== null) {
          return {
            status: 'failed',
            class: 'terminal',
            message: `${safe.error.message}. It was not removed: ${refusal}`,
          };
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
      } else {
        let present: boolean;
        try {
          present = await pathExists(execution.worktreePath);
        } catch (error) {
          return {
            status: 'failed',
            class: 'transient',
            message: error instanceof Error ? error.message : String(error),
          };
        }
        if (present) {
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
      }
      // Clears leftover admin data for worktrees whose directory vanished out-of-band.
      await exec.exec(['worktree', 'prune']).catch(() => undefined);
      return null;
    }
  );
  if (removal !== null) return removal;

  if (execution.branchToDelete !== null) {
    try {
      await exec.exec(['branch', '-D', '--', execution.branchToDelete]);
    } catch (error) {
      // A branch that is already gone satisfies the request, and one checked out in another
      // worktree is in use there and stays. Git says so on stderr; the error's message is
      // redacted and truncated for sharing.
      const settled = /not found|(?:checked out|used by worktree) at/iu;
      if (!(error instanceof ExecError && settled.test(error.stderr))) {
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

/**
 * Why a directory that is not a worktree any more must not be removed as the leftover of a
 * failed `git worktree remove` (git deletes the admin entry first), or null when it may be.
 * Checked on real paths immediately before the delete; any check that cannot be completed
 * refuses. Each reason says what was found, so the user can clean up by hand.
 */
export async function leftoverRemovalRefusal(
  execution: DeleteWorktreeExecution,
  scanLimit = LEFTOVER_SCAN_LIMIT
): Promise<string | null> {
  const target = execution.worktreePath;
  try {
    if ((await fs.realpath(target)) !== target) return 'its path passes through a symbolic link';
    const repository = await fs.realpath(execution.repositoryPath);
    const overlapRepository = overlap(target, repository, 'the repository');
    if (overlapRepository) return overlapRepository;

    const dotGit = path.join(target, '.git');
    if (!(await fs.lstat(dotGit)).isFile()) return 'its .git is not a file';
    const gitdir = /^gitdir: (.+)$/u.exec((await fs.readFile(dotGit, 'utf8')).trim())?.[1];
    if (gitdir === undefined) return 'its .git file does not name a Git admin entry';
    const exec = execution.git.exec(repository);
    const commonDir = (
      await exec.exec(['rev-parse', '--path-format=absolute', '--git-common-dir'])
    ).stdout.trim();
    const adminEntry = path.resolve(target, gitdir);
    const [entriesDir, name] = gitdir.split(/[\\/]/).slice(-2);
    if (
      entriesDir !== 'worktrees' ||
      path.dirname(adminEntry) !== path.join(await fs.realpath(commonDir), 'worktrees') ||
      (execution.gitAdminName != null && name !== execution.gitAdminName)
    ) {
      return `its .git file names ${adminEntry}, not this worktree's entry in this repository`;
    }
    if (await pathExists(adminEntry)) return `git still has its admin entry ${adminEntry}`;

    for (const listed of await listedWorktrees(execution, repository)) {
      const found = overlap(target, listed, 'the worktree');
      if (found) return `${found}, which git still lists`;
    }
    for (const other of execution.otherWorkspacePaths ?? []) {
      const real = await fs.realpath(other).catch(() => path.resolve(other));
      const found = overlap(target, real, 'the registered workspace');
      if (found) return found;
    }
    return await scanForRefusal(target, scanLimit);
  } catch (error) {
    return `it could not be checked (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** Equal, inside or containing `other`, described; null when the two are disjoint. */
function overlap(target: string, other: string, what: string): string | null {
  if (target === other) return `it is ${what} ${other}`;
  if (isInside(target, other)) return `it is inside ${what} ${other}`;
  if (isInside(other, target)) return `it contains ${what} ${other}`;
  return null;
}

function isInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** Real paths of every worktree git lists for this repository and the other known ones. */
async function listedWorktrees(
  execution: DeleteWorktreeExecution,
  repository: string
): Promise<string[]> {
  const repositories = [repository];
  for (const other of execution.otherRepositoryPaths ?? []) {
    if (await pathExists(other)) repositories.push(other);
  }
  const listed: string[] = [];
  for (const repo of repositories) {
    let stdout: string;
    try {
      // Only this directory: a registered path whose .git is gone never borrows a parent's.
      const env = { GIT_CEILING_DIRECTORIES: path.dirname(repo) };
      ({ stdout } = await execution.git
        .exec(repo)
        .exec(['worktree', 'list', '--porcelain', '-z'], { env }));
    } catch (error) {
      // A readable directory with no .git is not a repository any more: no worktrees.
      if (repo !== repository && (await isReadableWithoutGit(repo))) continue;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`listing the worktrees of ${repo} failed: ${reason}`);
    }
    for (const line of stdout.split('\0')) {
      if (!line.startsWith('worktree ')) continue;
      const listedPath = line.slice('worktree '.length);
      listed.push(await fs.realpath(listedPath).catch(() => path.resolve(listedPath)));
    }
  }
  return listed;
}

async function isReadableWithoutGit(directory: string): Promise<boolean> {
  try {
    await fs.readdir(directory);
  } catch {
    return false;
  }
  return fs.lstat(path.join(directory, '.git')).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  );
}

/**
 * Walks the directory without following links: refuses a nested `.git` (a repository,
 * submodule or worktree inside), a mount point, an unreadable directory, or a tree too large
 * to scan. Links are fine: the delete unlinks them and never descends through them.
 */
async function scanForRefusal(root: string, limit: number): Promise<string | null> {
  const rootDevice = (await fs.lstat(root)).dev;
  const pending = [root];
  let seen = 0;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (++seen > limit) {
        return `it holds more than ${limit} entries, too many to check`;
      }
      if (entry.name === '.git' && directory !== root) {
        return `it contains a nested Git repository, submodule or worktree at ${full}`;
      }
      if (!entry.isDirectory()) continue;
      if ((await fs.lstat(full)).dev !== rootDevice) return `it contains a mount point at ${full}`;
      pending.push(full);
    }
  }
  return null;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}
