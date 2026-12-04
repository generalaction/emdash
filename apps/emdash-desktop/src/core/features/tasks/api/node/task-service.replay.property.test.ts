/**
 * Law: for every stored worktree provenance, generated either valid (safe names, every
 * remote the spec needs configured) or with exactly one defect (nothing to replay, a
 * branch, base or remote name that starts with '-', a push without a push remote, a PR
 * without a base remote), replaying the creation never throws — not from re-provisioning,
 * not from provisioning a task whose creation failed. A defective spec settles as an error at stage 'replay' and reaches no host; a
 * valid one replays the creation exactly once with the branch the task was created on.
 *
 * Guards:
 *  - c0439a4379 (#2994) an exception from compiling the stored spec (a branch starting
 *    with '-') escaped the provisioning result instead of becoming a 'replay' failure.
 */
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { err, ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type * as RegistryVerbs from '@core/features/workspaces/api/node/registry-verbs';
import type { WorkspaceConfig } from '@core/primitives/workspaces/api';
import { TaskService } from './task-service';

const mocks = vi.hoisted(() => ({
  createWorkspaceRegistry: vi.fn(),
  createWorktreeThroughRegistry: vi.fn(),
  tryAcquireWorkspaceRuntime: vi.fn(),
}));

vi.mock('@core/features/workspaces/api/node/registry', () => ({
  createWorkspaceRegistry: mocks.createWorkspaceRegistry,
}));

vi.mock('@core/features/workspaces/api/node/registry-verbs', async (importOriginal) => ({
  ...(await importOriginal<typeof RegistryVerbs>()),
  createWorktreeThroughRegistry: mocks.createWorktreeThroughRegistry,
}));

vi.mock('@core/features/workspaces/api/node/runtime-access', () => ({
  tryAcquireWorkspaceRuntime: mocks.tryAcquireWorkspaceRuntime,
}));

type Git = WorkspaceConfig['git'];
type Remotes = { baseRemote: string | null; pushRemote: string | null };
/** A stored spec, the remotes it replays against, and the branch it must replay. */
type Case = { git: Git; remotes: Remotes; branch?: string };

// Names a git ref may legitimately carry, and names that start with '-' (which git
// would read as an option).
const safeNameArb = fc.oneof(
  fc.constantFrom('main', 'feature/x', 'a-b', 'release/2.0'),
  fc.stringMatching(/^[a-z][a-z0-9/-]{0,8}$/)
);
const dashNameArb = fc.oneof(
  fc.constantFrom('-x', '-', '--force'),
  fc.stringMatching(/^-[a-z0-9/-]{0,8}$/)
);
const optionalRemoteArb = fc.constantFrom<string | null>('origin', null);
const URL = 'https://example.com/repo.git';
const FORK_URL = 'https://example.com/fork.git';

/** Specs that replay: every name is safe and every remote the spec needs is configured. */
const validCaseArb: fc.Arbitrary<Case> = fc.oneof(
  fc
    .record({
      branch: safeNameArb,
      remotes: fc.record({ baseRemote: optionalRemoteArb, pushRemote: optionalRemoteArb }),
    })
    .map(({ branch, remotes }): Case => ({
      git: { kind: 'use-branch', branchName: branch },
      remotes,
      branch,
    })),
  fc
    .record({
      branch: safeNameArb,
      from: safeNameArb,
      remoteName: fc.option(fc.constantFrom('origin', 'upstream'), { nil: undefined }),
      push: fc.boolean(),
      baseRemote: optionalRemoteArb,
    })
    .map(({ branch, from, remoteName, push, baseRemote }): Case => ({
      git: {
        kind: 'create-branch',
        branchName: branch,
        fromBranch: remoteName
          ? { type: 'remote', branch: from, remote: { name: remoteName, url: URL } }
          : { type: 'local', branch: from },
        ...(push && { pushBranch: true }),
      },
      // Pushing needs a push remote; without pushing any push remote will do.
      remotes: { baseRemote, pushRemote: push ? 'origin' : null },
      branch,
    })),
  fc
    .record({
      prNumber: fc.integer({ min: 1, max: 999 }),
      head: safeNameArb,
      taskBranch: safeNameArb,
      isFork: fc.boolean(),
      pushRemote: optionalRemoteArb,
    })
    .map(({ prNumber, head, taskBranch, isFork, pushRemote }): Case => ({
      git: {
        kind: 'pr-branch',
        prNumber,
        headBranch: head,
        headRepositoryUrl: FORK_URL,
        isFork,
        taskBranch,
      },
      remotes: { baseRemote: 'origin', pushRemote },
      branch: taskBranch,
    })),
  // A same-repo PR without a recorded task branch: which branch it replays is not
  // part of this law, only that it replays.
  fc
    .record({ prNumber: fc.integer({ min: 1, max: 999 }), head: safeNameArb })
    .map(({ prNumber, head }): Case => ({
      git: {
        kind: 'pr-branch',
        prNumber,
        headBranch: head,
        headRepositoryUrl: FORK_URL,
        isFork: false,
      },
      remotes: { baseRemote: 'origin', pushRemote: 'origin' },
    }))
);

/** Specs with exactly one defect that makes them impossible to replay. */
const invalidCaseArb: fc.Arbitrary<Case> = fc.oneof(
  // Nothing was created from git, so there is nothing to replay.
  // Built per sample, so no run sees an object an earlier run handed to the service.
  fc.constant(null).map((): Case => ({
    git: { kind: 'none' },
    remotes: { baseRemote: 'origin', pushRemote: 'origin' },
  })),
  // The branch to check out reads as an option.
  dashNameArb.map((branchName): Case => ({
    git: { kind: 'use-branch', branchName },
    remotes: { baseRemote: 'origin', pushRemote: 'origin' },
  })),
  // The new branch, its local base, or its base remote reads as an option.
  fc
    .record({
      safe: safeNameArb,
      dash: dashNameArb,
      where: fc.constantFrom('branch', 'local-base', 'remote-name'),
    })
    .map(({ safe, dash, where }): Case => ({
      git: {
        kind: 'create-branch',
        branchName: where === 'branch' ? dash : safe,
        fromBranch:
          where === 'remote-name'
            ? { type: 'remote', branch: safe, remote: { name: dash, url: URL } }
            : { type: 'local', branch: where === 'local-base' ? dash : safe },
      },
      remotes: { baseRemote: 'origin', pushRemote: 'origin' },
    })),
  // The branch must be pushed but no push remote is configured.
  fc.record({ branch: safeNameArb, from: safeNameArb }).map(({ branch, from }): Case => ({
    git: {
      kind: 'create-branch',
      branchName: branch,
      fromBranch: { type: 'local', branch: from },
      pushBranch: true,
    },
    remotes: { baseRemote: 'origin', pushRemote: null },
  })),
  // A PR cannot be fetched without a base remote.
  fc.record({ head: safeNameArb, isFork: fc.boolean() }).map(({ head, isFork }): Case => ({
    git: {
      kind: 'pr-branch',
      prNumber: 7,
      headBranch: head,
      headRepositoryUrl: FORK_URL,
      isFork,
      taskBranch: head,
    },
    remotes: { baseRemote: null, pushRemote: 'origin' },
  })),
  // The PR's task branch (recorded, or the same-repo head) reads as an option.
  fc.record({ dash: dashNameArb, recorded: fc.boolean() }).map(({ dash, recorded }): Case => ({
    git: {
      kind: 'pr-branch',
      prNumber: 7,
      headBranch: dash,
      headRepositoryUrl: FORK_URL,
      isFork: false,
      ...(recorded && { taskBranch: dash }),
    },
    remotes: { baseRemote: 'origin', pushRemote: 'origin' },
  }))
);

function setup(git: Git, remotes: Remotes) {
  vi.clearAllMocks();
  const workspaceRow = {
    id: 'ws-task',
    kind: 'worktree',
    path: '/repo/.worktrees/task',
    parentId: 'ws-repo',
    observedStatus: 'absent',
    lastCreateOutcome: { status: 'failed' },
    config: { version: '2', git, workspace: { kind: 'new-worktree' } },
  };
  mocks.createWorkspaceRegistry.mockReturnValue({ getLive: () => workspaceRow });
  mocks.createWorktreeThroughRegistry.mockResolvedValue(ok(undefined));
  // Stop provisioning right after the creation gate; this law is about the gate.
  mocks.tryAcquireWorkspaceRuntime.mockResolvedValue(err({ type: 'missing-workspace' }));
  const taskRow = {
    id: 'task-1',
    projectId: 'project-1',
    workspaceId: 'ws-task',
    deletedAt: null,
  };
  const db = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [taskRow] }) }) }),
  };
  const project = {
    projectId: 'project-1',
    host: LOCAL_HOST_REF,
    repoPath: '/repo',
    gitRepository: { getEffectiveRemotes: async () => remotes },
    workspaceRegistry: {
      getProjectConfig: async () =>
        ok({ resolved: { preservePatterns: { value: ['.env'], from: 'built-in' } } }),
      deleteWorktree: vi.fn(async () => ok(undefined)),
    },
  };
  const service = new TaskService({
    db,
    projects: { requireAttached: () => ok(project) },
    sessions: {
      getTask: () => undefined,
      withWorkspaceLifecycle: (_id: string, run: () => Promise<unknown>) => run(),
    },
    creations: {
      pending: () => undefined,
      run: (_id: string, run: () => Promise<unknown>) => run(),
    },
    runtimes: {},
  } as never);
  return { service, project };
}

describe('TaskService replay of stored worktree provenance', () => {
  it('re-provisioning replays a valid spec once with its branch', async () => {
    await fc.assert(
      fc.asyncProperty(
        validCaseArb,
        fc.boolean(),
        async ({ git, remotes, branch }, removeFirst) => {
          const { service } = setup(git, remotes);

          const result = await service.reprovisionWorkspace('ws-task', { removeFirst });

          expect(result).toEqual(ok({}));
          expect(mocks.createWorktreeThroughRegistry).toHaveBeenCalledOnce();
          if (branch !== undefined) {
            expect(mocks.createWorktreeThroughRegistry.mock.calls[0]?.[1]).toMatchObject({
              branch,
            });
          }
        }
      )
    );
  });

  it('re-provisioning reports an invalid spec as a replay failure', async () => {
    await fc.assert(
      fc.asyncProperty(invalidCaseArb, fc.boolean(), async ({ git, remotes }, removeFirst) => {
        const { service } = setup(git, remotes);

        const result = await service.reprovisionWorkspace('ws-task', { removeFirst });

        expect(result).toMatchObject({ success: false, error: { type: 'replay' } });
        expect(mocks.createWorktreeThroughRegistry).not.toHaveBeenCalled();
      })
    );
  });

  it('provisioning a failed creation replays a valid spec and reports an invalid one', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          validCaseArb.map((c) => ({ ...c, valid: true })),
          invalidCaseArb.map((c) => ({ ...c, valid: false }))
        ),
        async ({ git, remotes, branch, valid }) => {
          const { service } = setup(git, remotes);

          const result = await service.provisionWorkspace('task-1');

          if (valid) {
            expect(mocks.createWorktreeThroughRegistry).toHaveBeenCalledOnce();
            if (branch !== undefined) {
              expect(mocks.createWorktreeThroughRegistry.mock.calls[0]?.[1]).toMatchObject({
                branch,
              });
            }
            expect(result).toEqual(err({ type: 'missing-workspace' }));
          } else {
            expect(mocks.createWorktreeThroughRegistry).not.toHaveBeenCalled();
            expect(result).toMatchObject({
              success: false,
              error: {
                type: 'setup-failed',
                stepKind: 'activation-gate',
                stepErrorType: 'replay',
              },
            });
          }
        }
      )
    );
  });
});
