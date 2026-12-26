import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listGitWorktrees } from '#primitives/git/api';
import { nativePathIdentityKey } from '#primitives/path/api';
import { ExecError, type BoundExec } from '#services/exec/api';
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
 *
 * Ownership: rollback deletes only what this attempt provably created. The worktree is
 * added locked with a reason unique to the attempt and unlocked as the last step, so the
 * lock identifies it even when `worktree add` itself fails late (a post-checkout hook),
 * and keeps everyone else from removing or replacing it meanwhile. The branch is deleted
 * only while it still points at the commit this attempt created it at and nobody uses it.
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
  const attempt: CreationAttempt = {
    lockReason: `${ATTEMPT_LOCK_PREFIX}${crypto.randomUUID()}`,
    createdWorktree: false,
    createdBranch: false,
    branchOid: null,
    configuredBranch: false,
  };

  const fail = async (stage: string, error: unknown): Promise<CreateWorktreeExecutionResult> => {
    await rollback(exec, execution, attempt);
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
    const target = await pathIdentity(execution.worktreePath);
    const worktrees = await listWorktrees(exec);
    await pruneBlockingRegistrations(exec, worktrees, target, execution.branch);
    // A prunable registration's directory is gone: there is nothing to reuse.
    const reused = worktrees.find((worktree) => !worktree.prunable && worktree.identity === target);
    existing = reused !== undefined;
    if (reused) {
      const worktreeExec = execution.git.exec(execution.worktreePath, {
        tier: 'creation',
        repository: execution.repositoryPath,
      });
      const current = (await worktreeExec.exec(['branch', '--show-current'])).stdout.trim();
      if (current !== execution.branch) {
        return {
          status: 'failed',
          stage: 'inspect',
          message:
            `Worktree ${execution.worktreePath} is checked out on ` +
            `${current || 'a detached HEAD'}, not ${execution.branch}`,
        };
      }
      if (reused.locked) {
        await execution.git.locks.withWriter(execution.worktreePath, () =>
          adoptAttemptLock(exec, worktreeExec, execution.worktreePath)
        );
      }
    }
  } catch (error) {
    return await fail('inspect', error);
  }

  if (!existing) {
    // Branch materialization from an arbitrary source ref (spec: pr-workspace-model
    // provisioning). Replay rule: an existing refs/heads/<branch> is never touched —
    // the fetch is skipped entirely and the branch reused, also when somebody else
    // creates it while the fetch runs.
    const fetchBranch = execution.gitSetup?.fetchBranch;
    if (fetchBranch && !(await branchExists(exec, execution.branch))) {
      execution.onStage('fetch-branch');
      try {
        attempt.branchOid = await fetchNewBranch(exec, execution.branch, fetchBranch);
        attempt.createdBranch = attempt.branchOid !== null;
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
        if (
          !(await branchExists(exec, execution.branch)) &&
          (await resolveCommit(exec, baseRef)) === null
        ) {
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
      // Concurrent adds against one repository are safe (conflict matrix); a transient
      // ref/index lock collision retries with short backoff instead of serializing.
      // Stop option parsing so the path and ref stay positional arguments.
      if (await branchExists(exec, execution.branch)) {
        await addLockedWorktree(exec, attempt, [
          '--end-of-options',
          execution.worktreePath,
          execution.branch,
        ]);
      } else if (execution.baseRef !== null) {
        // Read first: rollback after a failed add needs to know where the branch started.
        attempt.branchOid = await resolveCommit(exec, execution.baseRef);
        await addLockedWorktree(exec, attempt, [
          '--no-track',
          '-b',
          execution.branch,
          '--end-of-options',
          execution.worktreePath,
          execution.baseRef,
        ]);
        attempt.createdBranch = true;
      } else {
        // Structurally unreachable: input validation requires baseRef or fetchBranch,
        // and a settled fetch-branch guarantees the branch exists.
        throw new Error(`Branch ${execution.branch} does not exist and no base ref was given`);
      }
      attempt.createdWorktree = true;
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
      attempt.configuredBranch = true;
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
    if (attempt.createdWorktree) await releaseAttemptLock(exec, execution.worktreePath, attempt);
  } catch (error) {
    return await fail('verify', error);
  }

  return {
    status: 'succeeded',
    finalPath,
    createdWorktree: attempt.createdWorktree,
    createdBranch: attempt.createdBranch,
  };
}

const ATTEMPT_LOCK_PREFIX = 'emdash is creating this worktree: ';

/** What one creation attempt made, and how rollback recognizes it. */
type CreationAttempt = {
  /** Lock reason unique to this attempt; null when Git cannot record one (before 2.33). */
  lockReason: string | null;
  createdWorktree: boolean;
  createdBranch: boolean;
  /** The commit this attempt creates the branch at; null when unknown. */
  branchOid: string | null;
  configuredBranch: boolean;
};

/**
 * Creates `refs/heads/<branch>` from a remote ref and returns its OID, or null when somebody
 * else created the branch meanwhile. Fetching straight into the branch would fast-forward
 * theirs, so the fetch lands in a private ref (as in `executeUpdateWorktree`) and the
 * branch is created only if it does not exist.
 */
async function fetchNewBranch(
  exec: BoundExec,
  branch: string,
  source: { remote: string; sourceRef: string }
): Promise<string | null> {
  const tempRef = `refs/emdash/create/${crypto.randomUUID()}`;
  try {
    // Same hygiene as fetch-base: no tags, no FETCH_HEAD write, no auto maintenance.
    await exec.exec([
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-auto-maintenance',
      '--end-of-options',
      source.remote,
      `${source.sourceRef}:${tempRef}`,
    ]);
    const oid = (await exec.exec(['rev-parse', '--verify', tempRef])).stdout.trim();
    // A worktree can sit on a branch that has no commit yet. `git fetch` refuses to create
    // such a branch underneath it; `update-ref` would not.
    const holder = (await listWorktrees(exec)).find((worktree) => worktree.branch === branch);
    if (holder && !(await branchExists(exec, branch))) {
      throw new Error(`Branch ${branch} is already checked out at ${holder.path}`);
    }
    try {
      await exec.exec([
        'update-ref',
        '-m',
        `branch: Created from ${source.sourceRef}`,
        `refs/heads/${branch}`,
        oid,
        '0'.repeat(oid.length), // must not exist yet
      ]);
      return oid;
    } catch (error) {
      if (await branchExists(exec, branch)) return null;
      throw error;
    }
  } finally {
    await exec.exec(['update-ref', '-d', tempRef]).catch(() => undefined);
  }
}

/**
 * `git worktree add`, locked with the attempt's reason. Git before 2.33 rejects `--reason`
 * while parsing options, before it touches anything; the worktree is then added unlocked and
 * a failed add leaves its debris, since nothing tells it apart from somebody else's.
 */
async function addLockedWorktree(
  exec: BoundExec,
  attempt: CreationAttempt,
  args: string[]
): Promise<void> {
  const add = (lock: string[]) =>
    retryTransientLock(() => exec.exec(['worktree', 'add', ...lock, ...args]));
  if (attempt.lockReason !== null) {
    try {
      await add(['--lock', '--reason', attempt.lockReason]);
      return;
    } catch (error) {
      if (!rejectedReasonOption(error)) throw error;
      attempt.lockReason = null;
    }
  }
  await add([]);
}

function rejectedReasonOption(error: unknown): boolean {
  return (
    error instanceof ExecError &&
    error.exitCode === 129 &&
    /unknown option [`'"]?reason/i.test(error.stderr)
  );
}

/** Whether a worktree is locked with exactly this reason. Git prints plain ASCII verbatim. */
async function isLockHeld(exec: BoundExec, reason: string): Promise<boolean> {
  const { stdout } = await exec.exec(['worktree', 'list', '--porcelain']);
  return stdout.split(/\r?\n/).includes(`locked ${reason}`);
}

async function releaseAttemptLock(
  exec: BoundExec,
  worktreePath: string,
  attempt: CreationAttempt
): Promise<void> {
  if (attempt.lockReason === null) return;
  try {
    await exec.exec(['worktree', 'unlock', worktreePath]);
  } catch (error) {
    // Already unlocked by a creation that reused this worktree: nothing left to release.
    if (await isLockHeld(exec, attempt.lockReason)) throw error;
  }
}

/**
 * Reusing a worktree takes over the lock of the attempt that added it: a crash leaves that
 * lock behind and it would block deletion, and an attempt still running must not roll back
 * a worktree that is now in use here. Anybody else's lock stays. Runs under the worktree's
 * writer lock, as rollback does, so an attempt cannot be removing the worktree meanwhile.
 */
async function adoptAttemptLock(
  exec: BoundExec,
  worktreeExec: BoundExec,
  worktreePath: string
): Promise<void> {
  const adminDir = (
    await worktreeExec.exec(['rev-parse', '--path-format=absolute', '--git-dir'])
  ).stdout.trim();
  const reason = await fs.readFile(path.join(adminDir, 'locked'), 'utf8').catch(() => '');
  if (!reason.startsWith(ATTEMPT_LOCK_PREFIX)) return;
  // The attempt that holds it may release it first.
  await exec.exec(['worktree', 'unlock', worktreePath]).catch(() => undefined);
}

async function rollback(
  exec: BoundExec,
  execution: CreateWorktreeExecution,
  attempt: CreationAttempt
): Promise<void> {
  try {
    await execution.git.locks.withWriter(execution.worktreePath, async () => {
      if (attempt.lockReason === null) {
        if (attempt.createdWorktree) {
          await exec.exec(['worktree', 'remove', '--force', execution.worktreePath]);
        }
      } else if (await isLockHeld(exec, attempt.lockReason)) {
        // `worktree add -b` refuses an existing branch before it adds the worktree, so a
        // worktree of ours means the branch is ours too, even though the add failed.
        if (!attempt.createdWorktree && attempt.branchOid !== null) attempt.createdBranch = true;
        // Twice: once for uncommitted files, once for our own lock.
        await exec.exec(['worktree', 'remove', '--force', '--force', execution.worktreePath]);
      }
    });
    if (attempt.createdBranch) await deleteCreatedBranch(exec, execution.branch, attempt);
  } catch {
    // Best-effort only: leftover debris is surfaced by adoption, never hidden.
  }
}

/**
 * Deletes the branch unless it moved or somebody has it checked out. `update-ref` compares
 * the OID atomically but ignores checkouts, so an empty worktree of ours holds the branch
 * meanwhile: Git refuses to add it while the branch is in use, and refuses every other
 * checkout of the branch while it exists.
 */
async function deleteCreatedBranch(
  exec: BoundExec,
  branch: string,
  attempt: CreationAttempt
): Promise<void> {
  if (attempt.branchOid === null) return;
  const args = ['update-ref', '-d', `refs/heads/${branch}`, attempt.branchOid];
  const holdRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-branch-hold-'));
  const hold = path.join(holdRoot, 'hold');
  try {
    // Without a checkout Git runs no post-checkout hook either.
    await exec.exec(['worktree', 'add', '--no-checkout', '--end-of-options', hold, branch]);
    try {
      await retryTransientLock(() => exec.exec(args));
    } finally {
      await exec.exec(['worktree', 'remove', '--force', hold]);
    }
  } finally {
    await fs.rm(holdRoot, { recursive: true, force: true });
  }
  if (attempt.configuredBranch) {
    await exec.exec(['config', '--remove-section', `branch.${branch}`]);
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

async function resolveCommit(exec: BoundExec, ref: string): Promise<string | null> {
  try {
    const args = ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`];
    return (await exec.exec(args)).stdout.trim() || null;
  } catch {
    return null;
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
