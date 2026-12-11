import type { GitBranchRef, GitObjectRef } from '@emdash/core/runtimes/git/api';
import type { HostRuntimesClient } from '@emdash/core/services/runtime-broker/api';
import { err, ok, type Result } from '@emdash/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { tasks } from '@core/services/app-db/node/schema';
import { checkoutSelector, gitErrorMessage } from '@core/services/runtime-broker/node/git';
import type { McpToolDependencies } from './dependencies';

export type WorkspaceRuntime = Readonly<{
  client: HostRuntimesClient;
  /** Native path of the worktree on its own host. */
  path: string;
}>;

/** Resolves a task's workspace id, or a caller-facing reason it has none. */
export async function resolveTaskWorkspaceId(
  dependencies: McpToolDependencies,
  input: { projectId: string; taskId: string }
): Promise<Result<string, string>> {
  const [row] = await dependencies.db
    .select({ workspaceId: tasks.workspaceId })
    .from(tasks)
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId), isNull(tasks.deletedAt))
    )
    .limit(1);
  if (!row) return err(`Task not found in project ${input.projectId}: ${input.taskId}`);
  if (!row.workspaceId) {
    return err(`Task ${input.taskId} has no workspace yet`);
  }
  return ok(row.workspaceId);
}

/**
 * Resolves the runtime client for whichever host owns a workspace, so callers
 * work the same for a local worktree and one on a remote workspace server.
 */
export async function resolveWorkspaceRuntime(
  dependencies: McpToolDependencies,
  workspaceId: string
): Promise<Result<WorkspaceRuntime, string>> {
  const identity = await dependencies.workspaceIdentity.resolve(workspaceId);
  if (!identity) return err(`Workspace ${workspaceId} is no longer known`);
  const client = await dependencies.runtimes.client(identity.host);
  if (!client.success) {
    return err(`The task's host is unavailable (${client.error.type})`);
  }
  return ok({ client: client.data, path: identity.path });
}

export type WorktreeChangeCounts = Readonly<{
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
}>;

export type WorktreeChangesState =
  | { kind: 'clean' }
  /**
   * `counts` is null when the worktree is known to hold work but the per-kind
   * tally is not available: git declined to enumerate an oversized working set,
   * or the fresh diff saw a change the watcher-backed summary had not caught up
   * to yet.
   */
  | { kind: 'dirty'; counts: WorktreeChangeCounts | null }
  /** The worktree could not be inspected, so its state is not known either way. */
  | { kind: 'unknown'; reason: string };

/**
 * Reads a worktree's uncommitted-change state from git on whichever host owns
 * it, as freshly as the runtime allows.
 *
 * The workspace registry mirror also carries a `dirty` flag, but it is only as
 * fresh as the last host scan and is the wrong source for a destructive gate: an
 * agent that writes files and immediately asks to delete the task would be
 * checked against an observation that predates its own edits.
 *
 * Two reads, because neither is both fresh and complete:
 *
 * - the `status` live state runs `git status -uall`, so it is the only exposed
 *   read that reports untracked files, but it is recomputed by a filesystem
 *   watcher and so can lag a just-written file by the watcher's latency.
 * - `getChangedFiles` is a direct `git diff` with no cache in front of it, so it
 *   always reflects the current tracked-file state, but being a diff it never
 *   reports untracked files.
 *
 * Either read reporting work means dirty; only agreement on "nothing" is clean.
 * Anything unreadable is `unknown`, never clean, so the gate fails closed.
 */
export async function inspectWorktreeChanges(
  runtime: WorkspaceRuntime
): Promise<WorktreeChangesState> {
  const { client, path } = runtime;
  const checkout = checkoutSelector(path);
  let status: Awaited<ReturnType<ReturnType<typeof client.git.checkout.model.state>['snapshot']>>;
  let changed: Awaited<ReturnType<typeof client.git.checkout.getChangedFiles>>;
  try {
    [status, changed] = await Promise.all([
      client.git.checkout.model.state(checkout, 'status').snapshot(),
      client.git.checkout.getChangedFiles({ ...checkout, target: { kind: 'working-vs-head' } }),
    ]);
  } catch (error) {
    // A checkout that cannot even be opened (moved, deleted, never a repo)
    // rejects rather than reporting an error state.
    return { kind: 'unknown', reason: gitErrorMessage(error) };
  }

  if (!changed.success) return { kind: 'unknown', reason: gitErrorMessage(changed.error) };
  const changedTrackedFiles = changed.data.files.length;

  if (status.data.kind === 'too-many-files') {
    // Git gave up enumerating, which only happens with a very large working
    // set; that is emphatically not clean.
    return { kind: 'dirty', counts: null };
  }
  if (status.data.kind !== 'ok') {
    return { kind: 'unknown', reason: status.data.message };
  }

  const { staged, unstaged, conflicted, untracked } = status.data.summary;
  const counts = { staged, unstaged, untracked, conflicted };
  if (staged + unstaged + conflicted + untracked > 0) return { kind: 'dirty', counts };
  // The summary says clean, but it is the stale one of the two reads.
  if (changedTrackedFiles > 0) return { kind: 'dirty', counts: null };
  return { kind: 'clean' };
}

/** The task branch a delete would remove, as provisioned for its worktree. */
export type TaskBranch = Readonly<{
  name: string;
  /** The branch it was created from, compared against when it has no upstream. */
  fromBranch: GitBranchRef | null;
}>;

type HeadSnapshot = Awaited<
  ReturnType<ReturnType<HostRuntimesClient['git']['checkout']['model']['state']>['snapshot']>
>;

/** What a worktree has checked out, read once and shared by the delete checks. */
export type WorktreeHeadState =
  | { kind: 'read'; head: HeadSnapshot['data'] }
  | { kind: 'unknown'; reason: string };

/** Reads a worktree's HEAD (branch, detached commit, or unborn branch). */
export async function inspectWorktreeHead(runtime: WorkspaceRuntime): Promise<WorktreeHeadState> {
  const { client, path } = runtime;
  try {
    const head = await client.git.checkout.model.state(checkoutSelector(path), 'head').snapshot();
    return { kind: 'read', head: head.data };
  } catch (error) {
    return { kind: 'unknown', reason: gitErrorMessage(error) };
  }
}

export type DetachedCommitsState =
  /** HEAD is on a branch, or its detached commit is already on the task branch. */
  | { kind: 'safe' }
  /** Commits reachable from the detached HEAD but not from the task branch. */
  | { kind: 'orphaned'; count: number }
  | { kind: 'unknown'; reason: string };

/**
 * Checks whether removing the worktree would drop the last reference to
 * commits made on a detached HEAD.
 *
 * Removing a worktree removes its HEAD and reflog, so commits reachable only
 * from a detached HEAD lose their last reference even when the working tree is
 * clean. This counts the commits the task branch (or, when there is none, its
 * source branch) lacks. Commits that exist only on some other branch are
 * counted too, which can only ask for approval unnecessarily, never skip it.
 * An unreadable HEAD is `unknown`, so the gate fails closed.
 */
export async function inspectDetachedCommits(
  runtime: WorkspaceRuntime,
  head: WorktreeHeadState,
  branch: TaskBranch | null
): Promise<DetachedCommitsState> {
  if (head.kind === 'unknown') return { kind: 'unknown', reason: head.reason };
  if (head.head.kind !== 'detached') return { kind: 'safe' };

  const base: GitObjectRef | null = branch
    ? { kind: 'branch', branch: { type: 'local', branch: branch.name } }
    : null;
  if (!base) {
    return {
      kind: 'unknown',
      reason: 'the worktree has a detached HEAD and no task branch to compare its commits against',
    };
  }
  const { client, path } = runtime;
  let log: Awaited<ReturnType<typeof client.git.checkout.getLog>>;
  try {
    log = await client.git.checkout.getLog({
      ...checkoutSelector(path),
      options: { base, head: { kind: 'commit', sha: head.head.oid }, limit: 1 },
    });
  } catch (error) {
    return { kind: 'unknown', reason: gitErrorMessage(error) };
  }
  if (!log.success) return { kind: 'unknown', reason: gitErrorMessage(log.error) };
  const count = log.data.totalCount;
  return count === 0 ? { kind: 'safe' } : { kind: 'orphaned', count };
}

export type BranchDeletionState =
  | { kind: 'safe' }
  | { kind: 'unpushed'; count: number }
  /** The worktree is not on the task branch; `current` is what it has checked out, if anything. */
  | { kind: 'not-checked-out'; current: string | null }
  /**
   * HEAD could not be read, so which branch the host would delete is unknown.
   * Never gated: no approval makes deleting an unidentified branch right.
   */
  | { kind: 'unidentified'; reason: string }
  /** The worktree is on the task branch, but its commits could not be counted. */
  | { kind: 'unknown'; reason: string };

/**
 * Checks what deleting a worktree's task branch would lose.
 *
 * The host deletes whichever branch the worktree has checked out (falling back
 * to a recorded hint when HEAD is detached), not the provisioned branch. So this
 * first confirms the worktree is on the task branch: otherwise a branch delete
 * could remove a base branch such as `main`, or a branch none of these reads
 * inspected. The head state is watcher-backed, so a checkout made moments
 * before the delete can still slip past; that is the remaining race.
 *
 * It then counts the commits on the task branch that its upstream lacks, or,
 * for a branch that was never pushed, that its source branch lacks. The count
 * is a direct `git log` range rather than the registry mirror's `ahead`, for the
 * same freshness reason as {@link inspectWorktreeChanges}: an agent that
 * commits and immediately asks to delete must be checked against that commit.
 */
export async function inspectBranchDeletion(
  runtime: WorkspaceRuntime,
  branch: TaskBranch,
  head: WorktreeHeadState
): Promise<BranchDeletionState> {
  const { client, path } = runtime;
  const checkout = checkoutSelector(path);
  if (head.kind === 'unknown') return { kind: 'unidentified', reason: head.reason };

  const state = head.head;
  if (state.kind !== 'branch') return { kind: 'not-checked-out', current: null };
  const current = state.ref.replace(/^refs\/heads\//u, '');
  if (current !== branch.name) return { kind: 'not-checked-out', current };

  const tracking = state.upstream.kind === 'none' ? null : state.upstream.tracking;
  const base: GitObjectRef | null =
    tracking?.kind === 'resolved'
      ? { kind: 'commit', sha: tracking.oid }
      : branch.fromBranch
        ? { kind: 'branch', branch: branch.fromBranch }
        : null;
  if (!base) {
    return {
      kind: 'unknown',
      reason: 'the task branch has no upstream or source branch to compare its commits against',
    };
  }

  let log: Awaited<ReturnType<typeof client.git.checkout.getLog>>;
  try {
    log = await client.git.checkout.getLog({
      ...checkout,
      options: {
        base,
        head: { kind: 'branch', branch: { type: 'local', branch: branch.name } },
        // Only the range's total is needed, not the commits themselves.
        limit: 1,
      },
    });
  } catch (error) {
    return { kind: 'unknown', reason: gitErrorMessage(error) };
  }
  if (!log.success) return { kind: 'unknown', reason: gitErrorMessage(log.error) };

  const count = log.data.totalCount;
  return count === 0 ? { kind: 'safe' } : { kind: 'unpushed', count };
}
