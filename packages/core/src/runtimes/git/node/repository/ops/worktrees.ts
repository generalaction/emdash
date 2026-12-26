import type { GitWorktreeListEntry } from '#primitives/git/api';
import type { HostAbsolutePath } from '#primitives/path/api';
import {
  localBranchRefSchema,
  type WorktreeHeadSummary,
  type WorktreeSummary,
} from '#runtimes/git/api';

const UNBORN_OID = /^0+$/;

/** Maps parsed worktree records onto summaries; the first record is the main worktree. */
export function toWorktreeSummaries(
  entries: readonly GitWorktreeListEntry[],
  parsePath: (filePath: string) => HostAbsolutePath
): WorktreeSummary[] {
  return entries.map((entry, index) => ({
    worktreePath: parsePath(entry.path),
    isMain: index === 0,
    head: toWorktreeHead(entry),
    ...(entry.locked ? { locked: true } : {}),
    ...(entry.prunable ? { prunable: true } : {}),
    ...(entry.prunableReason !== null ? { prunableReason: entry.prunableReason } : {}),
  }));
}

function toWorktreeHead(entry: GitWorktreeListEntry): WorktreeHeadSummary {
  const ref = entry.branch ? localBranchRefSchema.parse(entry.branch) : null;
  if (ref && (!entry.head || UNBORN_OID.test(entry.head))) {
    return { kind: 'unborn', ref };
  }
  if (ref) return { kind: 'branch', ref };
  return { kind: 'detached' };
}
