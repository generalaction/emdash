import { describe, expect, it, vi } from 'vitest';
import type { ConversationProvider } from '@core/features/conversations/api/node/types';
import type { Workspace } from '@core/features/workspaces/api/node/workspace';
import type { TaskProviderOpts } from '@core/features/workspaces/api/node/workspace-factory';
import type { Task } from '@core/primitives/tasks/api';
import { buildTaskFromWorkspace } from './task-provider-assembly';
import type { TaskSessionLaunchContextSource } from './task-session-launch-context';

describe('buildTaskFromWorkspace', () => {
  it('gives the conversation provider the workspace path, clients and bound launch context', async () => {
    const workspace: Workspace = {
      id: 'workspace-1',
      host: { type: 'remote', id: 'ssh-1' },
      path: '/remote/worktree',
      files: { name: 'files' } as never,
      tuiAgents: { name: 'tui-agents' } as never,
    };
    const launchContextSource: TaskSessionLaunchContextSource = { resolve: vi.fn() };
    const bind = vi.fn(() => launchContextSource);
    const conversations = { name: 'conversations' } as unknown as ConversationProvider;
    const createConversationProvider = vi.fn((_options: TaskProviderOpts) => conversations);

    const result = await buildTaskFromWorkspace(
      { id: 'task-1' } as Task,
      workspace,
      'project-1',
      { bind },
      createConversationProvider,
      'feature/one',
      { type: 'local', branch: 'main' }
    );

    expect(bind).toHaveBeenCalledExactlyOnceWith({
      projectId: 'project-1',
      taskId: 'task-1',
      workspaceId: 'workspace-1',
    });
    expect(createConversationProvider).toHaveBeenCalledExactlyOnceWith({
      host: workspace.host,
      files: workspace.files,
      tuiAgents: workspace.tuiAgents,
      projectId: 'project-1',
      taskId: 'task-1',
      workspaceId: 'workspace-1',
      taskPath: '/remote/worktree',
      launchContextSource,
    });
    expect(result).toEqual({
      success: true,
      data: {
        conversationProvider: conversations,
        taskProvider: {
          taskId: 'task-1',
          taskBranch: 'feature/one',
          sourceBranch: { type: 'local', branch: 'main' },
          conversations,
        },
      },
    });
  });
});
