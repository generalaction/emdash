import { beforeEach, describe, expect, it, vi } from 'vitest';
import { previewServerService } from '@core/features/preview-servers/api/node/preview-server-service-instance';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import type { Project } from '@core/primitives/projects/api';
import type { GitRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { ProjectProvider, type ProjectProviderTransport } from './project-provider';

vi.mock('@core/features/preview-servers/api/node/preview-server-service-instance', () => ({
  previewServerService: { stopForProject: vi.fn() },
}));

type Worktree = {
  worktreePath: string;
  isMain: boolean;
  prunable: boolean;
  head: { kind: 'branch'; ref: string } | { kind: 'detached' };
};

function provider(worktrees: Worktree[]) {
  const listWorktrees = vi.fn(async () => ({
    success: true as const,
    data: {
      worktrees: worktrees.map((worktree) => ({
        ...worktree,
        worktreePath: hostPathFromNative(worktree.worktreePath),
      })),
    },
  }));
  const git = { repository: { listWorktrees } } as unknown as GitRuntimeClient;
  const project = { id: 'project-1', path: '/repo', type: 'local' } as unknown as Project;
  // The project's worktree pool lives under /worktrees (pre-fix the lookup was confined to it).
  const settings = {
    getPlacementContext: async () => ({
      hostWorktreeRoot: null,
      builtInWorktreeRoot: '/worktrees',
      homeDirectory: null,
      pathProfile: 'posix',
      hostTmux: null,
      appDefaultTmux: false,
    }),
  };
  const transport = { kind: 'local', settings } as unknown as ProjectProviderTransport;
  return new ProjectProvider(
    project,
    transport,
    {} as never,
    {} as never,
    true,
    git,
    {} as never,
    {} as never,
    {} as never,
    () => {}
  );
}

describe('ProjectProvider.findTaskWorktree', () => {
  // 7c9065e8ad (#2094), worktree-lookup half: the task's worktree was looked up only under
  // the project's worktree directory, so a task worktree checked out elsewhere was not found
  // and settings were shared to the wrong place. Its PR-worktree reuse half (20b1b4b73b) has
  // no counterpart today and is not tested.
  it('finds the branch worktree wherever it lives, including outside the repository', async () => {
    const found = await provider([
      {
        worktreePath: '/repo',
        isMain: true,
        prunable: false,
        head: { kind: 'branch', ref: 'refs/heads/main' },
      },
      {
        worktreePath: '/external/worktrees/task-one',
        isMain: false,
        prunable: false,
        head: { kind: 'branch', ref: 'refs/heads/emdash/task-one' },
      },
    ]).findTaskWorktree('refs/heads/emdash/task-one' as never);

    expect(found).toBe('/external/worktrees/task-one');
  });

  it('ignores the main checkout, prunable entries and other branches', async () => {
    const found = await provider([
      {
        worktreePath: '/repo',
        isMain: true,
        prunable: false,
        head: { kind: 'branch', ref: 'refs/heads/emdash/task-one' },
      },
      {
        worktreePath: '/gone/task-one',
        isMain: false,
        prunable: true,
        head: { kind: 'branch', ref: 'refs/heads/emdash/task-one' },
      },
      {
        worktreePath: '/repo/.worktrees/other',
        isMain: false,
        prunable: false,
        head: { kind: 'branch', ref: 'refs/heads/emdash/other' },
      },
    ]).findTaskWorktree('refs/heads/emdash/task-one' as never);

    expect(found).toBeNull();
  });
});

describe('ProjectProvider.dispose', () => {
  beforeEach(() => vi.clearAllMocks());

  function disposable(options: {
    resolveTmux: () => Promise<{ value: boolean }>;
    teardown?: () => Promise<void>;
  }) {
    const teardownAllForProject = vi.fn(options.teardown ?? (async () => {}));
    const releaseLeases = vi.fn();
    const project = new ProjectProvider(
      { id: 'project-1', path: '/repo', type: 'ssh', connectionId: 'ssh-1' } as unknown as Project,
      {
        kind: 'ssh',
        settings: { resolveTmux: options.resolveTmux },
        repoFacts: { dispose: async () => {} },
      } as unknown as ProjectProviderTransport,
      {} as never,
      { start: vi.fn(), stop: vi.fn() },
      true,
      {} as never,
      {} as never,
      {} as never,
      { teardownAllForProject },
      releaseLeases
    );
    return { project, teardownAllForProject, releaseLeases };
  }

  it('stops previews when tmux cannot be read', async () => {
    const { project, teardownAllForProject, releaseLeases } = disposable({
      resolveTmux: async () => {
        throw new Error('host offline');
      },
    });

    await project.dispose();

    expect(teardownAllForProject).toHaveBeenCalledExactlyOnceWith('project-1', 'detach');
    expect(previewServerService.stopForProject).toHaveBeenCalledExactlyOnceWith('project-1');
    expect(releaseLeases).toHaveBeenCalledOnce();
  });

  it('stops previews and still reports a failed task teardown', async () => {
    const { project, releaseLeases } = disposable({
      resolveTmux: async () => ({ value: false }),
      teardown: async () => {
        throw new Error('teardown failed');
      },
    });

    await expect(project.dispose()).rejects.toThrow('teardown failed');

    expect(previewServerService.stopForProject).toHaveBeenCalledExactlyOnceWith('project-1');
    expect(releaseLeases).toHaveBeenCalledOnce();
  });

  it.each([
    [true, 'detach'],
    [false, 'terminate'],
  ] as const)('tears tasks down by the tmux setting (%s)', async (value, mode) => {
    const { project, teardownAllForProject } = disposable({ resolveTmux: async () => ({ value }) });

    await project.dispose();

    expect(teardownAllForProject).toHaveBeenCalledExactlyOnceWith('project-1', mode);
  });
});
