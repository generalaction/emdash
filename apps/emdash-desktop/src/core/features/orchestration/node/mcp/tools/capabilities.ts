import {
  formatHostRef,
  hostRef,
  LOCAL_HOST_REF,
  type HostRef,
} from '@emdash/core/primitives/host/api';
import type { HostDependencySnapshot } from '@emdash/core/services/host-dependencies/node';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { listPlugins } from '@core/features/agents/api/node/plugin-registry';
import { workspaceRegistryTable } from '@core/features/workspaces/api/node/registry';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects, sshConnections, tasks } from '@core/services/app-db/node/schema';
import type { HostAvailabilityState } from '@core/services/hosts/api/availability';
import type { McpSessionScope } from '../../../api/node/mcp-server';
import type { EmdashMcpSettings } from '../../../api/settings';

export type CapabilitiesToolDeps = Readonly<{
  db: AppDb;
  getSettings: () => Promise<EmdashMcpSettings>;
  getHostAvailability?: (host: HostRef) => HostAvailabilityState;
  getDependencySnapshot?: (host: HostRef) => Promise<HostDependencySnapshot | undefined>;
}>;

const capabilitiesInputSchema = {
  includeUnavailableProviders: z
    .boolean()
    .optional()
    .describe('When true, include providers that are not currently installed on the caller host.'),
};

export function registerCapabilitiesTool(
  server: McpServer,
  caller: McpSessionScope,
  deps: CapabilitiesToolDeps
): void {
  server.registerTool(
    'emdash_capabilities',
    {
      title: 'Emdash Capabilities',
      description:
        'Return the current caller context (project, task, conversation, host, branch, worktree, nesting depth), connected hosts, and available ACP agent providers.',
      inputSchema: capabilitiesInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ includeUnavailableProviders }) => {
      const payload = await buildCapabilitiesPayload(caller, deps, {
        includeUnavailableProviders: includeUnavailableProviders ?? false,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    }
  );
}

export async function buildCapabilitiesPayload(
  caller: McpSessionScope,
  deps: CapabilitiesToolDeps,
  options: { includeUnavailableProviders?: boolean } = {}
) {
  const [settings, callerDetails, remoteConnections, dependencySnapshot] = await Promise.all([
    deps.getSettings(),
    loadCallerDetails(deps.db, caller),
    deps.db
      .select({
        id: sshConnections.id,
        name: sshConnections.name,
        host: sshConnections.host,
      })
      .from(sshConnections),
    deps.getDependencySnapshot?.(caller.hostRef).catch(() => undefined),
  ]);

  const localState = deps.getHostAvailability?.(LOCAL_HOST_REF) ?? { kind: 'ready' as const };
  const hosts = [
    {
      hostRef: formatHostRef(LOCAL_HOST_REF),
      type: 'local' as const,
      name: 'Local',
      availability: localState.kind,
    },
    ...remoteConnections.map((conn) => {
      const ref = hostRef('remote', conn.id);
      const state = deps.getHostAvailability?.(ref);
      return {
        hostRef: formatHostRef(ref),
        type: 'remote' as const,
        connectionId: conn.id,
        name: conn.name,
        host: conn.host,
        availability: state?.kind ?? 'unavailable',
      };
    }),
  ];

  const includeUnavailable = options.includeUnavailableProviders ?? false;
  const providers = listPlugins()
    .map((plugin) => {
      const depView = dependencySnapshot?.dependencies[plugin.metadata.id];
      const status = depView?.status ?? 'unknown';
      return {
        id: plugin.metadata.id,
        name: plugin.metadata.name,
        acpSupported: plugin.capabilities.acp.kind === 'supported',
        status,
        installed: status === 'available',
        capabilities: {
          models: plugin.capabilities.models.kind === 'selectable',
          effort: plugin.capabilities.effort.kind === 'selectable',
          autoApprove: plugin.capabilities.autoApprove.kind === 'supported',
          mcp: plugin.capabilities.mcp.kind === 'supported',
        },
      };
    })
    .filter((provider) => {
      if (!provider.acpSupported) return false;
      if (includeUnavailable || !dependencySnapshot) return true;
      return provider.installed;
    });

  return {
    caller: {
      projectId: caller.projectId,
      projectName: callerDetails.projectName,
      taskId: caller.taskId,
      taskName: callerDetails.taskName,
      conversationId: caller.conversationId,
      providerId: caller.providerId,
      hostRef: formatHostRef(caller.hostRef),
      hostType: caller.hostRef.type,
      workspaceId: callerDetails.workspaceId,
      workspacePath: callerDetails.workspacePath,
      branch: callerDetails.branch,
      depth: caller.depth ?? 0,
      maxDepth: settings.maxDepth,
    },
    settings: {
      enabled: settings.enabled,
      allowCrossProject: settings.allowCrossProject,
      maxDepth: settings.maxDepth,
    },
    hosts,
    providers,
  };
}

async function loadCallerDetails(db: AppDb, caller: McpSessionScope) {
  const [row] = await db
    .select({
      projectName: projects.name,
      taskName: tasks.name,
      taskBranch: tasks.taskBranch,
      workspaceId: tasks.workspaceId,
      workspacePath: workspaceRegistryTable.path,
      observedGit: workspaceRegistryTable.observedGit,
      workspaceConfig: workspaceRegistryTable.config,
    })
    .from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.projectId), isNull(projects.deletedAt)))
    .leftJoin(workspaceRegistryTable, eq(workspaceRegistryTable.id, tasks.workspaceId))
    .where(and(eq(tasks.id, caller.taskId), eq(tasks.projectId, caller.projectId)))
    .limit(1);

  const observedBranch =
    row?.observedGit && typeof row.observedGit === 'object' && 'branch' in row.observedGit
      ? (row.observedGit.branch ?? null)
      : null;
  const configuredBranch =
    row?.workspaceConfig?.git && 'branchName' in row.workspaceConfig.git
      ? (row.workspaceConfig.git.branchName ?? null)
      : null;

  return {
    projectName: row?.projectName ?? null,
    taskName: row?.taskName ?? null,
    workspaceId: row?.workspaceId ?? caller.workspaceId ?? null,
    workspacePath: row?.workspacePath ?? caller.workspacePath ?? null,
    branch: observedBranch ?? configuredBranch ?? row?.taskBranch ?? null,
  };
}
