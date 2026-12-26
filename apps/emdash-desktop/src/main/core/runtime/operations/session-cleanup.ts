import {
  parseHostRef,
  sshConnectionIdOf,
  type HostRef,
  type SerializedHostRef,
} from '@emdash/core/primitives/host/api';
import { terminalSessionIdentity } from '@emdash/core/runtimes/terminals/api';
import { workspaceLabel } from '@emdash/core/services/pty/api';
import {
  isRuntimeResolveError,
  runtimeHostUnavailable,
  runtimeResolveErrorAsError,
  type RuntimeBroker,
} from '@emdash/core/services/runtime-broker/api';
import type { Result } from '@emdash/shared';
import { WireError, type WireErrorCode } from '@emdash/wire/rpc';
import { and, eq, isNull, ne, or } from 'drizzle-orm';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { makePtySessionId } from '@core/primitives/pty/api';
import type { AppDb } from '@core/services/app-db/node/db';
import { conversations, terminals, type WorkspaceRow } from '@core/services/app-db/node/schema';
import type {
  AcpRuntimeClient,
  TerminalsRuntimeClient,
  TuiAgentsRuntimeClient,
} from '@main/gateway/desktop-workers';

export type LifecycleSessionTargets = {
  acpConversationIds: string[];
  tuiConversationIds: string[];
  terminalSessionIds: string[];
  /**
   * `<project>:<task>:<leaf>` of every session: the identity of TUI agents and of older
   * terminals. The terminals runtime qualifies its own with the workspace, which is added once
   * the workspace is known.
   */
  tmuxSessionIdentities: string[];
};

/** The task being deleted plus the host its sessions live on — all this module needs. */
export type LifecycleSessionScope = {
  taskId: string;
  projectId?: string | null;
  hostRef: SerializedHostRef;
};

export type LifecycleSessionContext = {
  workspace?: Pick<WorkspaceRow, 'id'>;
  workspacePath?: string;
};

/**
 * Clients of the host the sessions run on. They do not come from the project attachment:
 * project deletion drops that before it ends the sessions.
 */
export type SessionCleanupDependencies = {
  getAcpRuntimeClient(host: HostRef): Promise<AcpRuntimeClient>;
  getTerminalsRuntimeClient(host: HostRef): Promise<TerminalsRuntimeClient>;
  getTuiAgentsRuntimeClient(host: HostRef): Promise<TuiAgentsRuntimeClient>;
};

/**
 * Session cleanup on the runtime clients of the host each task's sessions run on, in the
 * shape task and project deletion take it.
 */
export function createLifecycleSessionCleanup(runtimes: Pick<RuntimeBroker, 'client'>) {
  const hostRuntimes = async (host: HostRef) => {
    const runtime = await runtimes.client(host);
    if (!runtime.success) throw runtimeResolveErrorAsError(runtime.error);
    return runtime.data;
  };
  const dependencies: SessionCleanupDependencies = {
    getAcpRuntimeClient: async (host) => (await hostRuntimes(host)).acp,
    getTerminalsRuntimeClient: async (host) => (await hostRuntimes(host)).terminals,
    getTuiAgentsRuntimeClient: async (host) => (await hostRuntimes(host)).tuiAgents,
  };
  return {
    resolve: (db: AppDb, scope: LifecycleSessionScope) => resolveLifecycleSessionTargets(db, scope),
    killAcp: (_db: AppDb, scope: LifecycleSessionScope, targets: LifecycleSessionTargets) =>
      killLifecycleAcpSessions(dependencies, scope, targets),
    killTerminals: (
      _db: AppDb,
      scope: LifecycleSessionScope,
      context: LifecycleSessionContext,
      targets: LifecycleSessionTargets
    ) => killLifecycleTerminalSessions(dependencies, scope, context, targets),
  };
}

type SessionTargetSets = {
  [K in keyof LifecycleSessionTargets]: Set<string>;
};

/**
 * Resolves the task-scoped sessions a task deletion should stop.
 * Path-scoped session cleanup is the workspace host's job (the removeWorktree
 * verb kills sessions under the worktree path).
 */
export async function resolveLifecycleSessionTargets(
  db: AppDb,
  operation: LifecycleSessionScope
): Promise<LifecycleSessionTargets> {
  const targets: SessionTargetSets = {
    acpConversationIds: new Set(),
    tuiConversationIds: new Set(),
    terminalSessionIds: new Set(),
    tmuxSessionIdentities: new Set(),
  };
  const [acpRows, tuiRows, terminalRows] = await Promise.all([
    db
      .select({
        id: conversations.id,
        taskId: conversations.taskId,
        projectId: conversations.projectId,
      })
      .from(conversations)
      .where(and(eq(conversations.taskId, operation.taskId), eq(conversations.type, 'acp'))),
    db
      .select({
        id: conversations.id,
        taskId: conversations.taskId,
        projectId: conversations.projectId,
      })
      .from(conversations)
      .where(
        and(
          eq(conversations.taskId, operation.taskId),
          or(ne(conversations.type, 'acp'), isNull(conversations.type))
        )
      ),
    db
      .select({ id: terminals.id, taskId: terminals.taskId, projectId: terminals.projectId })
      .from(terminals)
      .where(eq(terminals.taskId, operation.taskId)),
  ]);

  for (const row of acpRows) targets.acpConversationIds.add(row.id);
  for (const row of tuiRows) targets.tuiConversationIds.add(row.id);
  for (const row of terminalRows) {
    targets.terminalSessionIds.add(makePtySessionId(row.projectId, row.taskId, row.id));
  }
  for (const row of [...acpRows, ...tuiRows, ...terminalRows]) {
    if (row.projectId === null || row.taskId === null) continue;
    const identity = makePtySessionId(row.projectId, row.taskId, row.id);
    targets.tmuxSessionIdentities.add(identity);
  }

  return toArrays(targets);
}

/**
 * Ends the task's ACP sessions. Rejects with a `RuntimeResolveError` when the host's client
 * cannot be resolved, and with the collected failures when a session did not end.
 */
export async function killLifecycleAcpSessions(
  dependencies: SessionCleanupDependencies,
  operation: LifecycleSessionScope,
  targets: LifecycleSessionTargets
): Promise<void> {
  if (targets.acpConversationIds.length === 0) return;
  const host = parseHostRef(operation.hostRef);
  const client = await reachHost(host, () => dependencies.getAcpRuntimeClient(host));
  const failures: string[] = [];
  await endEach(failures, 'ACP conversation', targets.acpConversationIds, (id) =>
    client.terminate({ conversationId: id })
  );
  throwFailures(failures);
}

/**
 * Ends the task's TUI agents, terminals and tmux sessions. A session that does not end does
 * not stop the rest or the tmux kill; the collected failures are thrown at the end. Rejects
 * with a `RuntimeResolveError` when a client of the host cannot be resolved.
 */
export async function killLifecycleTerminalSessions(
  dependencies: SessionCleanupDependencies,
  operation: LifecycleSessionScope,
  context: LifecycleSessionContext,
  targets: LifecycleSessionTargets
): Promise<void> {
  const host = parseHostRef(operation.hostRef);
  const failures: string[] = [];
  if (targets.tuiConversationIds.length > 0) {
    const tui = await reachHost(host, () => dependencies.getTuiAgentsRuntimeClient(host));
    await endEach(failures, 'TUI conversation', targets.tuiConversationIds, (id) =>
      tui.delete({ conversationId: id })
    );
  }

  const { workspacePath } = context;
  const killsTerminals = workspacePath !== undefined && targets.terminalSessionIds.length > 0;
  if (killsTerminals || targets.tmuxSessionIdentities.length > 0) {
    const terminalClient = await reachHost(host, () =>
      dependencies.getTerminalsRuntimeClient(host)
    );
    const tmuxIdentities = new Set(targets.tmuxSessionIdentities);
    let answering = true;
    if (workspacePath) {
      const workspace = hostFileRefFromNativePath(workspacePath, sshConnectionIdOf(host));
      answering = await endEach(failures, 'terminal', targets.terminalSessionIds, (id) =>
        terminalClient.kill({ key: { workspace, id } })
      );
      // `kill` only knows terminals this run of the runtime has started. The tmux session of any
      // other terminal may still be running, under its workspace-qualified identity.
      for (const id of targets.terminalSessionIds) {
        tmuxIdentities.add(terminalSessionIdentity({ workspace, id }));
      }
    }
    if (answering && tmuxIdentities.size > 0) {
      await endEach(failures, 'tmux sessions of task', [operation.taskId], () =>
        terminalClient.killTmuxSessions({
          sessionIdentities: [...tmuxIdentities],
          workspaceLabel: workspacePath ? workspaceLabel(workspacePath) : undefined,
        })
      );
    }
  }
  throwFailures(failures);
}

/** Resolves a runtime client of the host; a host that cannot be reached is reported as such. */
async function reachHost<T>(host: HostRef, resolve: () => Promise<T>): Promise<T> {
  try {
    return await resolve();
  } catch (error) {
    if (isRuntimeResolveError(error)) throw error;
    throw runtimeResolveErrorAsError(runtimeHostUnavailable(host, errorMessage(error)));
  }
}

/**
 * Ends each session in turn and collects the ones that did not end; one that does not end
 * does not stop the rest. A call that times out, or whose connection is lost, means the
 * runtime is not answering: it is not asked again, since each further call would fail or wait
 * out its own deadline, and the result is false. The other runtimes of the host are still
 * asked: on this computer each one is a worker of its own.
 */
async function endEach(
  failures: string[],
  kind: string,
  ids: readonly string[],
  end: (id: string) => Promise<Result<unknown, unknown>>
): Promise<boolean> {
  for (const id of ids) {
    try {
      const result = await end(id);
      if (!result.success && !isMissingError(result.error)) {
        failures.push(`${kind} ${id}: ${errorMessage(result.error)}`);
      }
    } catch (error) {
      failures.push(`${kind} ${id}: ${errorMessage(error)}`);
      if (hasWireCode(error, 'DISCONNECTED') || hasWireCode(error, 'TIMEOUT')) return false;
    }
  }
  return true;
}

function hasWireCode(error: unknown, code: WireErrorCode): boolean {
  return error instanceof WireError && error.code === code;
}

function throwFailures(failures: readonly string[]): void {
  if (failures.length > 0) throw new Error(failures.join('; '));
}

function toArrays(targets: SessionTargetSets): LifecycleSessionTargets {
  return {
    acpConversationIds: [...targets.acpConversationIds],
    tuiConversationIds: [...targets.tuiConversationIds],
    terminalSessionIds: [...targets.terminalSessionIds],
    tmuxSessionIdentities: [...targets.tmuxSessionIdentities],
  };
}

function isMissingError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('type' in error)) return false;
  const type = String(error.type);
  return type === 'not-found' || type === 'workspace-not-found' || type === 'missing-workspace';
}

function errorMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String(error.message);
  }
  return String(error);
}
