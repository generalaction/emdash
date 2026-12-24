import { ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  resolveSessionTmux,
  TaskSessionLaunchContextResolver,
} from '../api/node/task-session-launch-context';

describe('TaskSessionLaunchContextResolver', () => {
  it('forces tmux off only for local Windows sessions', () => {
    expect(resolveSessionTmux({ type: 'local', id: 'local' }, true, 'win32')).toBe(false);
    expect(resolveSessionTmux({ type: 'local', id: 'local' }, true, 'darwin')).toBe(true);
    expect(resolveSessionTmux({ type: 'remote', id: 'ssh-1' }, true, 'win32')).toBe(true);
  });

  it('reads mutable launch policy from its authorities on every resolution', async () => {
    let taskName = 'Old task';
    let tmux = false;
    let shellSetup = 'source old-profile';
    let defaultBranch = 'main';
    let projectEnv = {
      CLAUDE_CONFIG_DIR: '/tmp/claude-old',
      EMDASH_TASK_NAME: 'cannot-override',
    };
    const identity = {
      workspaceId: 'workspace-1',
      projectId: 'project-1',
      host: { type: 'local', id: 'local' } as const,
      path: '/repo/worktree',
    };
    const select = vi.fn(() =>
      selecting({
        id: 'task-1',
        projectId: 'project-1',
        workspaceId: 'workspace-1',
        name: taskName,
      })
    );
    const getProjectConfig = vi.fn(async () =>
      ok({
        resolved: {
          shellSetup: { value: shellSetup, from: 'team' as const },
          env: { value: projectEnv, from: 'personal' as const },
        },
        teamConfig: { status: 'approved' as const, digest: 'd', commands: { shellSetup } },
      })
    );
    const settings = {
      resolveTmux: vi.fn(async () => ({
        value: tmux,
        provenance: { kind: 'set' as const },
      })),
      getStoredGitSettings: vi.fn(async () => ({
        defaultBranch: { remote: null, branch: defaultBranch },
      })),
      getPlacementContext: vi.fn(async () => ({
        hostWorktreeRoot: null,
        builtInWorktreeRoot: '/tmp/worktrees',
        homeDirectory: '/tmp',
        hostTmux: null,
        appDefaultTmux: false,
      })),
    };
    const repoFacts = {
      get: vi.fn(async () => ({ remotes: [], localBranches: [defaultBranch] })),
    };
    const resolver = new TaskSessionLaunchContextResolver({
      db: { select } as never,
      projects: {
        requireAttached: vi.fn(() =>
          ok({
            repoPath: '/repo',
            settings,
            repoFacts,
          } as never)
        ),
      },
      runtimes: {
        client: vi.fn(async () => ok({ workspaceRegistry: { getProjectConfig } } as never)),
      },
      workspaceIdentity: { resolve: vi.fn(async () => identity) },
    });
    const source = resolver.bind({
      projectId: 'project-1',
      taskId: 'task-1',
      workspaceId: 'workspace-1',
    });

    const first = await source.resolve();

    taskName = 'New task';
    tmux = true;
    shellSetup = 'source new-profile';
    defaultBranch = 'trunk';
    projectEnv = {
      CLAUDE_CONFIG_DIR: '/tmp/claude-new',
      EMDASH_TASK_NAME: 'still-cannot-override',
    };
    const second = await source.resolve();

    expect(first).toMatchObject({
      success: true,
      data: {
        tmux: false,
        shellSetup: 'source old-profile',
        env: {
          CLAUDE_CONFIG_DIR: '/tmp/claude-old',
          EMDASH_TASK_NAME: 'old-task',
          EMDASH_DEFAULT_BRANCH: 'main',
        },
      },
    });
    expect(second).toMatchObject({
      success: true,
      data: {
        tmux: true,
        shellSetup: 'source new-profile',
        env: {
          CLAUDE_CONFIG_DIR: '/tmp/claude-new',
          EMDASH_TASK_NAME: 'new-task',
          EMDASH_DEFAULT_BRANCH: 'trunk',
        },
      },
    });
    expect(select).toHaveBeenCalledTimes(2);
    expect(getProjectConfig).toHaveBeenCalledTimes(2);
    expect(settings.resolveTmux).toHaveBeenCalledTimes(2);
  });

  it('does not let a task-bound source silently follow a replacement workspace', async () => {
    const requireAttached = vi.fn();
    const resolver = new TaskSessionLaunchContextResolver({
      db: {
        select: vi.fn(() =>
          selecting({
            id: 'task-1',
            projectId: 'project-1',
            workspaceId: 'workspace-2',
            name: 'Task',
          })
        ),
      } as never,
      projects: { requireAttached },
      runtimes: { client: vi.fn() },
      workspaceIdentity: { resolve: vi.fn() },
    });
    const source = resolver.bind({
      projectId: 'project-1',
      taskId: 'task-1',
      workspaceId: 'workspace-1',
    });

    await expect(source.resolve()).resolves.toEqual({
      success: false,
      error: {
        type: 'missing-workspace',
        message: 'Task task-1 is not bound to workspace workspace-1',
      },
    });
    expect(requireAttached).not.toHaveBeenCalled();
  });

  it('returns the live workspace config for a fork pull request workspace', async () => {
    const workspaceConfig = {
      version: '2' as const,
      git: {
        kind: 'pr-branch' as const,
        prNumber: 42,
        headBranch: 'feature/fork-change',
        headRepositoryUrl: 'https://github.com/example/fork.git',
        isFork: true,
      },
      workspace: { kind: 'new-worktree' as const },
    };
    const { resolver, select } = resolverForRow({
      id: 'task-1',
      projectId: 'project-1',
      workspaceId: 'workspace-1',
      name: 'Fork PR',
      workspaceConfig,
    });

    const result = await resolver.resolve({ projectId: 'project-1', taskId: 'task-1' });

    expect(result).toMatchObject({ success: true, data: { workspaceConfig } });
    expect(select).toHaveBeenCalledOnce();
  });

  it('leaves workspace config undefined when the task has no live workspace row', async () => {
    const { resolver } = resolverForRow({
      id: 'task-1',
      projectId: 'project-1',
      workspaceId: 'workspace-1',
      name: 'Task',
      workspaceConfig: null,
    });

    const result = await resolver.resolve({ projectId: 'project-1', taskId: 'task-1' });

    expect(result).toMatchObject({ success: true, data: { workspaceConfig: undefined } });
  });
});

const TASK_ROW = {
  id: 'task-1',
  projectId: 'project-1',
  workspaceId: 'workspace-1',
  name: 'Task',
  workspaceConfig: null,
};

describe('TaskSessionLaunchContextResolver team shell setup', () => {
  const env = { value: {}, from: 'built-in' };
  const resolveWith = async (projectConfig: unknown) => {
    const { resolver } = resolverForRow(TASK_ROW, projectConfig);
    const result = await resolver.resolve({ projectId: 'project-1', taskId: 'task-1' });
    if (!result.success) throw new Error(result.error.type);
    return result.data;
  };

  it('replaces a team value from a Host that cannot ask for approval', async () => {
    expect(
      await resolveWith({ resolved: { shellSetup: { value: 'source team', from: 'team' }, env } })
    ).toMatchObject({ shellSetup: 'source host', teamConfigBlocked: true });
  });

  it('keeps the Host value when only other team commands are blocked on an older Host', async () => {
    expect(
      await resolveWith({
        resolved: {
          setup: { value: 'x', from: 'team' },
          shellSetup: { value: 'source resolved-host', from: 'host-default' },
          env,
        },
      })
    ).toMatchObject({ shellSetup: 'source resolved-host', teamConfigBlocked: true });
  });

  it('is unaffected on an older Host when the project has no team commands', async () => {
    expect(
      await resolveWith({
        resolved: { shellSetup: { value: 'source host', from: 'host-default' }, env },
      })
    ).toMatchObject({ shellSetup: 'source host', teamConfigBlocked: false });
  });

  it('uses the already gated value of a current Host', async () => {
    expect(
      await resolveWith({
        resolved: { shellSetup: { value: 'source host', from: 'host-default' }, env },
        teamConfig: { status: 'pending', digest: 'd', commands: { shellSetup: 'source team' } },
      })
    ).toMatchObject({ shellSetup: 'source host', teamConfigBlocked: true });
  });
});

function resolverForRow(
  row: Record<string, unknown>,
  projectConfig: unknown = {
    resolved: {
      shellSetup: { value: undefined, from: 'built-in' as const },
      env: { value: {}, from: 'built-in' as const },
    },
  }
) {
  const select = vi.fn(() => selecting(row));
  const resolver = new TaskSessionLaunchContextResolver({
    db: { select } as never,
    projects: {
      requireAttached: vi.fn(() =>
        ok({
          repoPath: '/repo',
          settings: {
            resolveTmux: vi.fn(async () => ({
              value: false,
              provenance: { kind: 'set' as const },
            })),
            getStoredGitSettings: vi.fn(async () => ({
              defaultBranch: { remote: null, branch: 'main' },
            })),
            getPlacementContext: vi.fn(async () => ({
              hostWorktreeRoot: null,
              builtInWorktreeRoot: '/tmp/worktrees',
              homeDirectory: '/tmp',
              hostTmux: null,
              appDefaultTmux: false,
            })),
          },
          repoFacts: { get: vi.fn(async () => ({ remotes: [], localBranches: ['main'] })) },
        } as never)
      ),
    },
    runtimes: {
      client: vi.fn(async () =>
        ok({
          workspaceRegistry: {
            getProjectConfig: vi.fn(async () => ok(projectConfig)),
          },
          hostSettings: {
            get: vi.fn(async () => ok({ settings: { shellSetup: 'source host' } })),
          },
        } as never)
      ),
    },
    workspaceIdentity: {
      resolve: vi.fn(async () => ({
        workspaceId: 'workspace-1',
        projectId: 'project-1',
        host: { type: 'local', id: 'local' } as const,
        path: '/repo/worktree',
      })),
    },
  });
  return { resolver, select };
}

function selecting<T>(row: T) {
  const filtered = {
    where: () => ({
      limit: async () => [row],
    }),
  };
  return {
    from: () => ({
      leftJoin: () => filtered,
      where: filtered.where,
    }),
  };
}
