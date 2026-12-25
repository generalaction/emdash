import { promises as fs } from 'node:fs';
import path from 'node:path';
import { listGitWorktrees } from '#primitives/git/api';
import { nativePathIdentityKey } from '#primitives/path/api';
import type { BoundExec } from '#services/exec/api';
import { isLeadingDashRef, LEADING_DASH_REF_MESSAGE, type WorkspaceGitSetup } from '../api/schemas';
import type { RegistryGitContext } from './git-context';
import { retryTransientLock } from './git-schedule';
import { parseRemoteRef } from './remote-names';
import { toWorktreeListEntry, type WorktreeListEntry } from './scan/observe-git';
import { validateWorktreePath } from './worktree-path-safety';

export type CreateWorktreeExecution = {
  /** The owning runtime's git context — budget slots and the budgeted exec factory. */
  git: RegistryGitContext;
  repositoryPath: string;
  /** Resolved target path; may not exist yet. */
  worktreePath: string;
  branch: string;
  /** Null when gitSetup.fetchBranch materializes the branch instead. */
  baseRef: string | null;
  /** Structured branch setup (spec: pr-workspace-model provisioning). */
  gitSetup?: WorkspaceGitSetup;
  /** Overlay feeder: called as each stage begins. */
  onStage: (stage: string) => void;
};

export type CreateWorktreeExecutionResult =
  | {
      status: 'succeeded';
      finalPath: string;
      createdWorktree: boolean;
      /** True when the branch was created by this run (vs reusing an existing branch). */
      createdBranch: boolean;
    }
  | { status: 'failed'; stage: string; message: string };

/**
 * The foreground createWorktree stage pipeline (ADR 0005): inspect → resolve-base →
 * add-worktree → verify. This is everything an agent needs to start working — tracked
 * files checked out and functional git. Artifact cloning, branch pushing, and ref
 * freshening are background steps owned by the runtime, never awaited here. Failures
 * return stage-tagged results for the durable outcome; rollback of artifacts created in
 * this attempt is best-effort — irremovable debris is left for auto-adoption to surface.
 */
export async function executeCreateWorktree(
  execution: CreateWorktreeExecution
): Promise<CreateWorktreeExecutionResult> {
  // Creation-tier budget slots: starts immediately even under saturated probe load.
  const exec = execution.git.exec(execution.repositoryPath, {
    tier: 'creation',
    repository: execution.repositoryPath,
  });
  let existing = false;
  let createdWorktree = false;
  let createdBranch = false;
  let pathExistedBefore: boolean | 'unknown' = 'unknown';
  let branchOidForRollback: string | null = null;

  const fail = async (stage: string, error: unknown): Promise<CreateWorktreeExecutionResult> => {
    await rollback(exec, execution, {
      createdWorktree,
      createdBranch,
      pathExistedBefore,
      branchOidForRollback,
    });
    return {
      status: 'failed',
      stage,
      message: error instanceof Error ? error.message : String(error),
    };
  };

  execution.onStage('inspect');
  // Before any git runs: covers callers that bypass the input schema.
  if (isLeadingDashRef(execution.branch) || isLeadingDashRef(execution.baseRef)) {
    return { status: 'failed', stage: 'inspect', message: LEADING_DASH_REF_MESSAGE };
  }
  try {
    const safe = await validateWorktreePath({
      repoPath: execution.repositoryPath,
      targetPath: execution.worktreePath,
      mutation: 'create',
    });
    if (!safe.success) {
      return { status: 'failed', stage: 'inspect', message: safe.error.message };
    }
    pathExistedBefore = await pathExistsStrict(execution.worktreePath);
    const target = await pathIdentity(execution.worktreePath);
    const worktrees = await listWorktrees(exec);
    await pruneBlockingRegistrations(exec, worktrees, target, execution.branch);
    // A prunable registration's directory is gone: there is nothing to reuse.
    existing = worktrees.some((worktree) => !worktree.prunable && worktree.identity === target);
    if (existing) {
      const current = (
        await execution.git
          .exec(execution.worktreePath, { tier: 'creation', repository: execution.repositoryPath })
          .exec(['branch', '--show-current'])
      ).stdout.trim();
      if (current !== execution.branch) {
        return {
          status: 'failed',
          stage: 'inspect',
          message:
            `Worktree ${execution.worktreePath} is checked out on ` +
            `${current || 'a detached HEAD'}, not ${execution.branch}`,
        };
      }
    }
  } catch (error) {
    return await fail('inspect', error);
  }

  if (!existing) {
    // Branch materialization from an arbitrary source ref (spec: pr-workspace-model
    // provisioning). Replay rule: an existing refs/heads/<branch> is never touched —
    // the fetch is skipped entirely and the branch reused. The destination is always
    // host-constructed from the verb's own branch, with a plain (never force) refspec.
    const fetchBranch = execution.gitSetup?.fetchBranch;
    const branchExistedBefore = await branchExists(exec, execution.branch);
    if (fetchBranch && !(await branchExists(exec, execution.branch))) {
      execution.onStage('fetch-branch');
      try {
        // Same hygiene as fetch-base: no tags, no FETCH_HEAD write, no auto maintenance.
        await exec.exec([
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          '--no-auto-maintenance',
          '--end-of-options',
          fetchBranch.remote,
          `${fetchBranch.sourceRef}:refs/heads/${execution.branch}`,
        ]);
        // The fetched branch belongs to this attempt: rollback deletes it on failure.
        createdBranch = true;
        branchOidForRollback = await localBranchOid(exec, execution.branch);
      } catch (error) {
        return await fail('fetch-branch', error);
      }
    }

    // Stale-is-fine: creation never fetches when the base ref resolves locally. Only an
    // unresolvable remote-shaped ref triggers a targeted single-ref fetch — no --all,
    // no --prune, no tags. Failure surfaces git's own error; no emdash timeout or retry.
    if (execution.baseRef !== null) {
      const baseRef = execution.baseRef;
      execution.onStage('resolve-base');
      try {
        if (!(await branchExists(exec, execution.branch)) && !(await refResolves(exec, baseRef))) {
          const remoteRef = await parseRemoteRef(exec, baseRef);
          if (remoteRef) {
            execution.onStage('fetch-base');
            // Hygiene (spec: git concurrency model): no FETCH_HEAD write, no auto
            // maintenance kicked off on the creation path. Flags first, then stop option
            // parsing so the remote and refspec stay positional arguments.
            await exec.exec([
              'fetch',
              '--no-tags',
              '--no-write-fetch-head',
              '--no-auto-maintenance',
              '--end-of-options',
              remoteRef.remote,
              `+refs/heads/${remoteRef.branch}:refs/remotes/${remoteRef.remote}/${remoteRef.branch}`,
            ]);
          }
          // Non-remote-shaped unresolvable refs fall through: add-worktree fails with
          // git's own "invalid reference" error, exactly as it would have after a fetch.
        }
      } catch (error) {
        return await fail('resolve-base', error);
      }
    }

    execution.onStage('add-worktree');
    try {
      // The inspect snapshot can be stale by the time Git mutates the repository.
      // Refresh both observations immediately before add so an unknown or newly
      // occupied path is treated as user-owned during rollback.
      pathExistedBefore = 'unknown';
      pathExistedBefore = await pathExistsStrict(execution.worktreePath);
      const addTarget = await pathIdentity(execution.worktreePath);
      const addWorktrees = await listWorktrees(exec);
      if (
        addWorktrees.some((worktree) => !worktree.prunable && worktree.identity === addTarget)
      ) {
        pathExistedBefore = true;
      }
      if (!branchExistedBefore && branchOidForRollback === null && execution.baseRef !== null) {
        branchOidForRollback = await refOid(exec, execution.baseRef);
      }
      // Concurrent adds against one repository are safe (conflict matrix); a transient
      // ref/index lock collision retries with short backoff instead of serializing.
      // Stop option parsing so the path and ref stay positional arguments.
      if (await branchExists(exec, execution.branch)) {
        await retryTransientLock(() =>
          exec.exec([
            'worktree',
            'add',
            '--no-checkout',
            '--end-of-options',
            execution.worktreePath,
            execution.branch,
          ])
        );
      } else if (execution.baseRef !== null) {
        const baseRef = execution.baseRef;
        await retryTransientLock(() =>
          exec.exec([
            'worktree',
            'add',
            '--no-checkout',
            '--no-track',
            '-b',
            execution.branch,
            '--end-of-options',
            execution.worktreePath,
            baseRef,
          ])
        );
        createdBranch = true;
      } else {
        // Structurally unreachable: input validation requires baseRef or fetchBranch,
        // and a settled fetch-branch guarantees the branch exists.
        throw new Error(`Branch ${execution.branch} does not exist and no base ref was given`);
      }
      createdWorktree = true;
      await execution.git
        .exec(execution.worktreePath, { tier: 'creation', repository: execution.repositoryPath })
        .exec(['checkout', '--end-of-options', execution.branch]);
    } catch (error) {
      return await fail('add-worktree', error);
    }
  }

  // Unconditionally idempotent plain config sets, running on the fresh and the
  // reused-branch/replay path alike. Branch-scoped keys land in the repository's
  // common config — the same place branch.<name>.remote/.merge always live.
  const { upstream, breadcrumb } = execution.gitSetup ?? {};
  if (upstream || breadcrumb) {
    execution.onStage('configure-branch');
    try {
      const entries: Array<[string, string]> = [];
      if (upstream) {
        entries.push([`branch.${execution.branch}.remote`, upstream.remote]);
        entries.push([`branch.${execution.branch}.merge`, upstream.mergeRef]);
      }
      if (breadcrumb) {
        entries.push([`branch.${execution.branch}.emdash-pr-url`, breadcrumb.prUrl]);
      }
      for (const [key, value] of entries) {
        await exec.exec(['config', key, value]);
      }
    } catch (error) {
      return await fail('configure-branch', error);
    }
  }

  execution.onStage('verify');
  let finalPath: string;
  try {
    finalPath = await canonicalOrResolved(execution.worktreePath);
    const identity = nativePathIdentityKey(finalPath);
    if (!(await listWorktrees(exec)).some((worktree) => worktree.identity === identity)) {
      return await fail(
        'verify',
        new Error(`Worktree was not listed after creation: ${execution.worktreePath}`)
      );
    }
  } catch (error) {
    return await fail('verify', error);
  }

  return { status: 'succeeded', finalPath, createdWorktree, createdBranch };
}

async function rollback(
  exec: BoundExec,
  execution: CreateWorktreeExecution,
  created: {
    createdWorktree: boolean;
    createdBranch: boolean;
    pathExistedBefore: boolean | 'unknown';
    branchOidForRollback: string | null;
  }
): Promise<void> {
  let listed: RegisteredWorktree[] | null = null;
  try {
    // A path is removable only when this attempt completed its own `worktree add`.
    // A failed add may have raced with another creator, and an unknown path state
    // is conservatively treated as pre-existing.
    if (created.createdWorktree && created.pathExistedBefore === false) {
      listed = await listWorktrees(exec);
      const target = await pathIdentity(execution.worktreePath);
      const registered = listed.find(
        (worktree) =>
          !worktree.prunable && worktree.identity === target && worktree.branch === execution.branch
      );
      if (registered) {
        await exec.exec(['worktree', 'remove', '--force', registered.path]);
        listed = null;
      }
    }
    if (
      created.createdBranch &&
      created.branchOidForRollback !== null &&
      (listed ?? (await listWorktrees(exec))).every(
        (worktree) => worktree.branch !== execution.branch
      )
    ) {
      await exec.exec([
        'update-ref',
        '-d',
        `refs/heads/${execution.branch}`,
        created.branchOidForRollback,
      ]);
      for (const key of [
        `branch.${execution.branch}.remote`,
        `branch.${execution.branch}.merge`,
        `branch.${execution.branch}.emdash-pr-url`,
      ]) {
        await exec.exec(['config', '--unset-all', key]).catch(() => undefined);
      }
    }
  } catch {
    // Best-effort only: leftover debris is surfaced by adoption, never hidden.
  }
}

async function pathExistsStrict(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

async function localBranchOid(exec: BoundExec, branch: string): Promise<string | null> {
  return refOid(exec, `refs/heads/${branch}`);
}

async function refOid(exec: BoundExec, ref: string): Promise<string | null> {
  try {
    const result = await exec.exec(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return result.stdout.trim() || null;
  } catch {
    return null;
  }
}

type RegisteredWorktree = WorktreeListEntry & { identity: string };

async function listWorktrees(exec: BoundExec): Promise<RegisteredWorktree[]> {
  return await Promise.all(
    (await listGitWorktrees(exec)).map(async (entry) => ({
      ...toWorktreeListEntry(entry),
      identity: await pathIdentity(entry.path),
    }))
  );
}

/**
 * A worktree directory deleted out-of-band leaves its registration behind, and
 * `worktree add` then refuses the path ("missing but already registered") or the
 * branch ("already used by worktree") until someone prunes — so prune, but only when
 * a stale registration blocks this creation.
 *
 * Prune, never `worktree remove <path>`: the listing is stale by the time cleanup
 * runs, and a concurrent creation may have recreated that path; removing by path
 * would delete its fresh checkout. Prune re-checks inside git that the directory is
 * gone, skips locked registrations (including the lock `worktree add` holds while
 * initializing), and never deletes working-tree files. The cost: other stale
 * registrations go too, as they already do on every deleteWorktree.
 */
async function pruneBlockingRegistrations(
  exec: BoundExec,
  worktrees: RegisteredWorktree[],
  target: string,
  branch: string
): Promise<void> {
  const blocked = worktrees.some(
    (worktree) => worktree.prunable && (worktree.identity === target || worktree.branch === branch)
  );
  if (!blocked) return;
  // Best-effort: anything still blocking surfaces as add-worktree's git error.
  await exec.exec(['worktree', 'prune']).catch(() => undefined);
}

async function branchExists(exec: BoundExec, branch: string): Promise<boolean> {
  try {
    await exec.exec(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function refResolves(exec: BoundExec, ref: string): Promise<boolean> {
  try {
    await exec.exec(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function pathIdentity(target: string): Promise<string> {
  return nativePathIdentityKey(await canonicalOrResolved(target));
}

/**
 * Canonicalizes a missing path through its deepest existing ancestor, the way git
 * records worktree paths — otherwise a deleted worktree under a symlinked root never
 * matches its own stale registration.
 */
async function canonicalOrResolved(target: string): Promise<string> {
  const resolved = path.resolve(target);
  try {
    return await fs.realpath(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(await canonicalOrResolved(parent), path.basename(resolved));
  }
}
