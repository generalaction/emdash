import type { LocalBranchRef, WorktreeSummary } from '@emdash/core/runtimes/git/api';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import { ProjectProvider } from './project-provider';

// Law: for every task branch and every `git worktree list` (any directory names, main checkout,
// detached and unborn heads, stale `prunable` registrations whose directory is gone), the lookup
// returns the path of a live linked worktree checked out on that branch whenever one is listed,
// whatever its directory is called, and returns nothing when none is listed. Each generated entry
// is first given a role (live task worktree, stale task registration, main checkout on the task
// branch, another branch, detached, unborn on the task branch) and rendered from it; the expected
// answers are the paths of the entries generated as live task worktrees.
//
// Guards:
// - 9d8ff21dd7: lookup only checked `<pool>/<branchName>`, so a worktree whose directory name
//   diverged from its branch (renamed branch, sanitized name) was not found.
// - ca501b2b94 (#1961), lookup half: a stale (deleted-directory) registration for the branch is
//   never returned as its worktree; the `git worktree prune` half has no counterpart in today's
//   lookup and is not tested.
//
// Run count and seed come from tooling/vitest/setup-fast-check.mjs.

vi.mock('@core/features/preview-servers/api/node/preview-server-service-instance', () => ({
  previewServerService: { stopForProject: vi.fn() },
}));

const branches = ['main', 'feature/a', 'feature-a', 'emdash/task-1', 'emdash/renamed'] as const;
const branchRef = fc.constantFrom(...branches).map((branch) => `refs/heads/${branch}`);
// Directory names deliberately unrelated to, equal to, or derived from a branch name.
const directoryName = fc.oneof(
  fc.constantFrom(...branches),
  fc.constantFrom(...branches.map((branch) => branch.replaceAll('/', '-'))),
  fc.constantFrom('task-1', 'old-name', 'a', 'repo'),
  fc.stringMatching(/^[a-z0-9-]{1,8}$/)
);

type Head = WorktreeSummary['head'];
type Role = 'live' | 'stale' | 'main-checkout' | 'other-branch' | 'detached' | 'unborn';
type Generated = { role: Role; directory: string; isMain: boolean; prunable: boolean; head: Head };

// One listed entry, built from its role relative to the task branch.
function entryFor(taskBranch: string): fc.Arbitrary<Generated> {
  const otherRef = branchRef.filter((ref) => ref !== taskBranch);
  const onTask = { kind: 'branch', ref: taskBranch } as Head;
  const role = (
    name: Role,
    rest: fc.Arbitrary<{ isMain: boolean; prunable: boolean; head: Head }>
  ) =>
    fc
      .tuple(directoryName, rest)
      .map(([directory, fields]): Generated => ({ role: name, directory, ...fields }));
  return fc.oneof(
    role('live', fc.constant({ isMain: false, prunable: false, head: onTask })),
    role('stale', fc.constant({ isMain: false, prunable: true, head: onTask })),
    role('main-checkout', fc.constant({ isMain: true, prunable: false, head: onTask })),
    role(
      'other-branch',
      fc.record({
        isMain: fc.boolean(),
        prunable: fc.boolean(),
        head: otherRef.map((ref) => ({ kind: 'branch', ref }) as Head),
      })
    ),
    role(
      'detached',
      fc.record({
        isMain: fc.boolean(),
        prunable: fc.boolean(),
        head: fc.constant({ kind: 'detached' } as Head),
      })
    ),
    role(
      'unborn',
      fc.record({
        isMain: fc.boolean(),
        prunable: fc.constant(false),
        head: fc.constant({ kind: 'unborn', ref: taskBranch } as Head),
      })
    )
  );
}

const scenario = branchRef.chain((taskBranch) =>
  fc.record({
    taskBranch: fc.constant(taskBranch),
    entries: fc.array(entryFor(taskBranch), { maxLength: 6 }),
  })
);

const pathOf = (index: number, item: Generated) => `/pool/${index}/${item.directory}`;

function worktreeList(entries: Generated[]): WorktreeSummary[] {
  return entries.map((item, index) => ({
    worktreePath: hostPathFromNative(pathOf(index, item)),
    isMain: item.isMain,
    head: item.head,
    ...(item.prunable ? { prunable: true } : {}),
  }));
}

function findTaskWorktree(entries: Generated[], taskBranch: string): Promise<string | null> {
  const provider = {
    repoPath: '/repo',
    repository: { kind: 'path', path: '/repo' },
    git: {
      repository: {
        listWorktrees: async () => ({
          success: true,
          data: { worktrees: worktreeList(entries) },
        }),
      },
    },
  };
  return ProjectProvider.prototype.findTaskWorktree.call(
    provider as unknown as ProjectProvider,
    taskBranch as LocalBranchRef
  );
}

describe('ProjectProvider.findTaskWorktree properties', () => {
  it('finds a live linked worktree checked out on the branch, whatever its directory', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async ({ taskBranch, entries }) => {
        const live = entries.flatMap((item, index) =>
          item.role === 'live' ? [pathOf(index, item)] : []
        );
        const found = await findTaskWorktree(entries, taskBranch);
        if (live.length === 0) expect(found).toBeNull();
        else expect(live).toContain(found);
      })
    );
  });
});
