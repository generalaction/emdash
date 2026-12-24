import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { err, ok, type Result } from '@emdash/shared';
import { and, eq, getTableColumns, isNull } from 'drizzle-orm';
import type { ProjectAttachmentError } from '@core/features/projects/api';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import { resolveProjectEffectiveSettings } from '@core/features/projects/api/node/settings/effective-settings';
import { teamConfigBlock } from '@core/features/projects/api/team-config';
import {
  liveWorkspaces,
  workspaceRegistryTable as workspaces,
} from '@core/features/workspaces/api/node/registry';
import { getTaskEnvVars } from '@core/features/workspaces/api/node/workspace-env';
import type {
  WorkspaceIdentity,
  WorkspaceIdentityService,
} from '@core/features/workspaces/api/node/workspace-identity-service';
import type { WorkspaceConfig } from '@core/primitives/workspaces/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks } from '@core/services/app-db/node/schema';
import { hostSettingsDefaults } from '@core/services/runtime-broker/node/host-settings';

export type TaskSessionLaunchContext = Readonly<{
  workspace: WorkspaceIdentity;
  tmux: boolean;
  shellSetup?: string;
  /** The project's `.emdash.json` commands are being skipped, `shellSetup` included. */
  teamConfigBlocked: boolean;
  env: Readonly<Record<string, string>>;
  workspaceConfig?: WorkspaceConfig;
}>;

export type TaskSessionLaunchContextInput = Readonly<{
  projectId: string;
  taskId: string;
  workspaceId?: string;
}>;

export type TaskSessionLaunchContextError =
  | ProjectAttachmentError
  | { type: 'missing-task'; message: string }
  | { type: 'missing-workspace'; message: string };

export type TaskSessionLaunchContextSource = Readonly<{
  resolve(): Promise<Result<TaskSessionLaunchContext, TaskSessionLaunchContextError>>;
}>;

export class TaskSessionLaunchContextResolver {
  constructor(
    private readonly dependencies: Readonly<{
      db: AppDb;
      projects: Pick<ProjectAttachmentManager, 'requireAttached'>;
      runtimes: Pick<RuntimeBroker, 'client'>;
      workspaceIdentity: Pick<WorkspaceIdentityService, 'resolve'>;
    }>
  ) {}

  bind(input: TaskSessionLaunchContextInput): TaskSessionLaunchContextSource {
    return { resolve: () => this.resolve(input) };
  }

  async resolve(
    input: TaskSessionLaunchContextInput
  ): Promise<Result<TaskSessionLaunchContext, TaskSessionLaunchContextError>> {
    const [task] = await this.dependencies.db
      .select({ ...getTableColumns(tasks), workspaceConfig: workspaces.config })
      .from(tasks)
      .leftJoin(workspaces, and(eq(tasks.workspaceId, workspaces.id), liveWorkspaces()))
      .where(
        and(
          eq(tasks.id, input.taskId),
          eq(tasks.projectId, input.projectId),
          isNull(tasks.deletedAt)
        )
      )
      .limit(1);
    if (!task) {
      return err({ type: 'missing-task', message: `Task ${input.taskId} not found` });
    }
    if (!task.workspaceId) {
      return err({
        type: 'missing-workspace',
        message: `Task ${input.taskId} has no workspace`,
      });
    }
    if (input.workspaceId !== undefined && task.workspaceId !== input.workspaceId) {
      return err({
        type: 'missing-workspace',
        message: `Task ${input.taskId} is not bound to workspace ${input.workspaceId}`,
      });
    }

    const project = this.dependencies.projects.requireAttached(input.projectId);
    if (!project.success) return project;

    const identity = await this.dependencies.workspaceIdentity.resolve(task.workspaceId);
    if (!identity || identity.projectId !== input.projectId) {
      return err({
        type: 'missing-workspace',
        message: `Workspace ${task.workspaceId} was not found`,
      });
    }

    const runtime = await this.dependencies.runtimes.client(identity.host);
    if (!runtime.success) return runtime;

    const [effective, tmux, projectConfig] = await Promise.all([
      resolveProjectEffectiveSettings({
        settings: project.data.settings,
        repoFacts: project.data.repoFacts,
      }),
      project.data.settings.resolveTmux(),
      runtime.data.workspaceRegistry.getProjectConfig({ workspaceId: identity.workspaceId }),
    ]);
    if (!projectConfig.success) {
      return err({
        type: 'missing-workspace',
        message: `Workspace ${identity.workspaceId} has no project configuration`,
      });
    }

    const { resolved } = projectConfig.data;
    const blocked = teamConfigBlock(projectConfig.data);
    // A 13.7 Host has already removed an unapproved value. An older one returns it, so the
    // desktop falls back to the Host default itself.
    const shellSetup =
      blocked === 'host-outdated' && resolved.shellSetup?.from === 'team'
        ? (await hostSettingsDefaults(runtime.data.hostSettings)).shellSetup
        : resolved.shellSetup?.value;

    return ok({
      workspace: identity,
      workspaceConfig: task.workspaceConfig ?? undefined,
      tmux: resolveSessionTmux(identity.host, tmux.value),
      shellSetup,
      teamConfigBlocked: blocked !== null,
      env: {
        ...resolved.env.value,
        ...getTaskEnvVars({
          taskId: task.id,
          taskName: task.name,
          taskPath: identity.path,
          projectPath: project.data.repoPath,
          defaultBranch: effective.defaultBranch.value?.branch ?? null,
          portSeed: identity.path,
        }),
      },
    });
  }
}

export function resolveSessionTmux(
  host: WorkspaceIdentity['host'],
  requested: boolean,
  platform: NodeJS.Platform = process.platform
): boolean {
  return host.type === 'local' && platform === 'win32' ? false : requested;
}
