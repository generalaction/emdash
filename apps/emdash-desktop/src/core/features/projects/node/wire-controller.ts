import { hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { runtimeResolveErrorAsError } from '@emdash/core/services/runtime-broker/api';
import { err, ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import type { Contract, ContractImpl } from '@emdash/wire/rpc';
import { expose, query } from '@emdash/wire/state';
import {
  projectsWireContract,
  type ProjectListData,
  type ProjectHostParams,
} from '@core/features/projects/api';
import { projectEvents } from '@core/features/projects/node';
import { nativePathFromHost, resolveRelativePath } from '@core/primitives/desktop-runtime/api';
import { appDbPokes } from '@core/services/app-db/node/pokes';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import { createProjectOperations, type ProjectOperationDependencies } from './controller';
import {
  createProjectFromRemote,
  unknownToProjectCreationError,
} from './operations/create-project-from-remote';
import { deleteProject } from './operations/deleteProject';

type ContractDefinitionsOf<TContract> = TContract extends Contract<infer Defs> ? Defs : never;
type ProjectsWireImpl = ContractImpl<ContractDefinitionsOf<typeof projectsWireContract>>;
export type ProjectsWireController = {
  impl: ProjectsWireImpl;
  dispose(): Promise<void>;
};

export function createProjectsWireController(
  dependencies: ProjectOperationDependencies
): ProjectsWireController {
  const projectOperations = createProjectOperations(dependencies);
  const projectList = createProjectListProvider(projectOperations);
  const attachments = expose(projectsWireContract.attachments, {
    state: ({ projectId }, scope) => dependencies.projects.track(projectId, scope),
  });
  return {
    impl: {
      createProject: (input) => projectOperations.createProject(input),
      inspectProjectPath: (input) => projectOperations.inspectProjectPath(input),
      trustRepository: ({ host, path, safeDirectory }) =>
        projectOperations.trustRepository(hostRefForProjectHost(host), path, safeDirectory),
      initializeRepository: ({ projectId }) => projectOperations.initializeRepository(projectId),
      resolveRepositoryDestination: (input) =>
        projectOperations.resolveRepositoryDestination(input),
      getDefaultRepositoriesRoot: (host) =>
        projectOperations.getDefaultRepositoriesRoot(hostRefForProjectHost(host)),
      ensureDefaultRepositoriesRoot: (host) =>
        projectOperations.ensureDefaultRepositoriesRoot(hostRefForProjectHost(host)),
      getProjectSettingsPage: ({ projectId }) =>
        projectOperations.getProjectSettingsPage(projectId),
      updateProjectSettings: ({ projectId, patch }) =>
        projectOperations.updateProjectSettings(projectId, patch),
      shareProjectSettingsToConfig: ({ projectId, request }) =>
        projectOperations.shareProjectSettingsToConfig(projectId, request),
      migrateProjectConfig: ({ projectId, request }) =>
        projectOperations.migrateProjectConfig(projectId, request),
      approveTeamConfig: ({ projectId, digest }) =>
        projectOperations.approveTeamConfig(projectId, digest),
      revokeTeamConfigApproval: ({ projectId }) =>
        projectOperations.revokeTeamConfigApproval(projectId),
      countProjectsUsingProviderAccount: ({ providerId, accountId }) =>
        projectOperations.countProjectsUsingProviderAccount(providerId, accountId),
      updateProjectConnection: ({ projectId, connectionId }) =>
        projectOperations.updateProjectConnection(projectId, connectionId),
      renameProject: ({ projectId, name }) => projectOperations.renameProject(projectId, name),
      recoverAttachment: ({ projectId }) => dependencies.projects.recover(projectId),
      refreshPullRequestsRegistration: async ({ projectId }) => {
        await dependencies.pullRequestsRegistration?.refreshOpenProject(projectId);
      },
      getHostHomeDir: async (input) => {
        const runtime = await acquireHostRuntime(dependencies, input);
        return nativePathFromHost((await runtime.files.getHomeDir()).path);
      },
      createHostDirectory: async ({ host, root, path }) => {
        const runtime = await acquireHostRuntime(dependencies, host);
        return runtime.files.fs.createDirectory({ path: resolveRelativePath(root, path) });
      },
      listHostDirectory: async ({ host, path }) => {
        const runtime = await acquireHostRuntime(dependencies, host);
        return runtime.files.fs.listDirectory({ path });
      },
      events: projectEvents,
      projectList,
      attachments,
      projectConfig: forwardLiveModel(projectsWireContract.projectConfig, ({ projectId }) =>
        dependencies.projectSettings.getProjectConfigLiveSource(projectId)
      ),
      create: {
        run: (input, ctx) => createProjectFromRemote(dependencies, input, ctx),
        toError: unknownToProjectCreationError,
      },
      delete: async (input) => {
        const result = await deleteProject(dependencies.projectDeletion, input.projectId);
        return result.success ? ok({}) : err(result.error);
      },
    },
    async dispose() {
      await attachments.dispose();
      await projectList.dispose();
    },
  };
}

function createProjectListProvider(projectOperations: ReturnType<typeof createProjectOperations>) {
  const scope = createScope({ label: 'project-list-provider' });
  return expose(
    projectsWireContract.projectList,
    {
      list: query<ProjectListData>({
        fetch: async () => ({ projects: await projectOperations.getProjects() }),
        pokes: [appDbPokes.projects.subscription()],
        scope,
      }),
    },
    { scope }
  );
}

async function acquireHostRuntime(
  dependencies: ProjectOperationDependencies,
  host: ProjectHostParams
) {
  const runtime = await dependencies.runtimes.client(hostRefForProjectHost(host));
  if (!runtime.success) throw runtimeResolveErrorAsError(runtime.error);
  return runtime.data;
}

function hostRefForProjectHost(host: ProjectHostParams) {
  return host.type === 'ssh' ? hostRef('remote', host.connectionId) : LOCAL_HOST_REF;
}
