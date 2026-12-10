import { formatHostRef } from '@emdash/core/primitives/host/api';
import {
  LOCAL_HOST_REF,
  parseHostRef,
  type HostRef,
  type SerializedHostRef,
} from '@emdash/core/primitives/host/api';
import { acpErr, providerOptionValuesSchema } from '@emdash/core/runtimes/acp/api/client';
import { err, ok, type Result } from '@emdash/shared';
import { createKeyedLanes } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import type { LiveSource } from '@emdash/wire/rpc';
import { createController, type CallMeta, type Controller } from '@emdash/wire/rpc';
import { and, eq } from 'drizzle-orm';
import { conversationRegistryTable as conversations } from '@core/features/conversations/api/node/registry';
import { createConversationOperations } from '@core/features/conversations/node/controller';
import type { CompensationRunner } from '@core/features/conversations/node/createConversation';
import type { ProjectAttachmentError } from '@core/features/projects/api';
import {
  requireAttachedProjectOrThrow,
  withAttachedProject,
} from '@core/features/projects/api/node/attached-project';
import type { ProjectAttachmentManager } from '@core/features/projects/api/node/project-attachment-manager';
import type { TaskSessionLaunchContextResolver } from '@core/features/tasks/api/node/task-session-launch-context';
import type { TaskSessionManager } from '@core/features/tasks/api/node/task-session-manager';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import type { AppDb } from '@core/services/app-db/node/db';
import { tasks } from '@core/services/app-db/node/schema';
import {
  prepareTerminalFiles,
  type TerminalFileSources,
} from '@core/services/attachments/node/prepare-terminal-files';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import { conversationsContract } from '../api';
import {
  throwConversationsRuntimeResolveError,
  type ConversationsAcpStartInput,
  type ConversationsHostRuntimesClient,
  type ConversationsRuntimeBroker,
  type ConversationsRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';
import { conversationWireEvents } from './event-host';
import { getProviderSettingsService } from './provider-settings-service';
import type { TranscriptCacheService } from './transcript-cache-service';

type ConversationRouteTarget = Readonly<{
  conversationId: string;
  projectId: string;
  taskId: string;
  conversationType: 'pty' | 'acp';
  providerId: string | null;
  sessionId: string | null;
  workspaceId?: string;
  workspacePath?: string;
  config?: typeof conversations.$inferSelect.config;
  host: HostRef;
}>;

type ConversationRuntimeTarget = ConversationRouteTarget &
  Readonly<{
    acpInput?: ConversationsAcpStartInput;
  }>;

type WorkspaceIdentityResolver = Readonly<{
  resolve(workspaceId: string): Promise<{ host: HostRef; path: string } | null>;
}>;

type ConversationRuntimeHooks = Readonly<{
  recordTuiInput(target: ConversationRouteTarget): Promise<void>;
}>;

export type CreateConversationsWireControllerOptions = Readonly<{
  db: AppDb;
  terminalFileSources: TerminalFileSources;
  runtimes: ConversationsRuntimeBroker;
  workspaceIdentity: WorkspaceIdentityResolver;
  resolveTarget?: (conversationId: string) => Promise<ConversationRuntimeTarget>;
  hooks?: ConversationRuntimeHooks;
  getProviderEnv?: (providerId: string) => Promise<Record<string, string> | undefined>;
  sessionLaunchContexts: Pick<TaskSessionLaunchContextResolver, 'resolve'>;
  logger: Logger;
  projects: Pick<ProjectAttachmentManager, 'requireAttached'>;
  telemetry: TelemetryService;
  taskSessions: Pick<TaskSessionManager, 'getTask'>;
  withCompensation: CompensationRunner;
  hostIsReachable: (hostRef: SerializedHostRef) => boolean;
  transcriptCache?: Pick<
    TranscriptCacheService,
    'getSnapshot' | 'saveSnapshot' | 'markStale' | 'delete'
  >;
}>;

export function createConversationsWireController(
  options: CreateConversationsWireControllerOptions
): Controller {
  const resolveRoute =
    options.resolveTarget ??
    ((conversationId: string) =>
      resolveConversationRouteTarget(conversationId, options.workspaceIdentity, options.db));
  const resolveAttachTarget =
    options.resolveTarget ??
    ((conversationId: string) =>
      resolveConversationAttachTarget(conversationId, options.workspaceIdentity, options.db));
  const resolveStartTarget =
    options.resolveTarget ??
    ((conversationId: string) =>
      resolveConversationStartTarget(
        conversationId,
        options.workspaceIdentity,
        options.db,
        options.getProviderEnv,
        options.sessionLaunchContexts
      ));
  // Conversations attached via the lightweight path (without resolving provider env /
  // task launch context) hydrate their full descriptor on demand before the first
  // materializing sendPrompt or startSession.
  type AcpAttachError =
    Awaited<ReturnType<ConversationsHostRuntimesClient['acp']['attach']>> extends Result<
      unknown,
      infer E
    >
      ? E
      : never;
  const attachedWithoutEnv = new Set<string>();
  const pendingEnvHydration = new Map<
    string,
    Promise<Result<void, AcpAttachError | RuntimeResolveError | ProjectAttachmentError>>
  >();
  // Tracks prompt dispatches per conversation so an overlapping or mid-turn
  // `loadHistory` write-through cannot clear `stale` before the new turn commits.
  const promptEpoch = new Map<string, number>();
  const inFlightPrompts = new Map<string, number>();
  const hooks = options.hooks ?? createDefaultRuntimeHooks(options);
  const configurationChanges = createKeyedLanes();
  const conversationOperations = createConversationOperations({
    db: options.db,
    taskSessions: options.taskSessions,
    telemetry: options.telemetry,
    withCompensation: options.withCompensation,
    runtimes: options.runtimes,
    hostIsReachable: options.hostIsReachable,
    workspaceIdentity: options.workspaceIdentity,
  });
  const target = (conversationId: string) => resolveRoute(conversationId);
  const attachTarget = (conversationId: string) => resolveAttachTarget(conversationId);
  const startTarget = (conversationId: string) => resolveStartTarget(conversationId);
  const run = <T, E>(
    conversationId: string,
    work: (
      client: ConversationsHostRuntimesClient,
      target: ConversationRouteTarget
    ) => Promise<Result<T, E>>
  ) => withConversationRuntime(options, target(conversationId), work);

  const acpSessions = forwardLiveModel(conversationsContract.acp.sessions, (key, name) =>
    resolveProjectRuntimeSource(
      options,
      key.projectId,
      Promise.resolve(parseHostRef(key.host)),
      (client) => client.acp.sessions.state(undefined, name).asLiveSource()
    )
  );
  const acpSession = forwardLiveModel(conversationsContract.acp.session, (key, name) =>
    resolveConversationRuntimeSource(options, target(key.conversationId), (client) =>
      client.acp.session.state(key, name).asLiveSource()
    )
  );
  const acpSubagent = forwardLiveModel(conversationsContract.acp.subagent, (key, name) =>
    resolveConversationRuntimeSource(options, target(key.conversationId), (client) =>
      client.acp.subagent.state(key, name).asLiveSource()
    )
  );
  const tuiSessions = forwardLiveModel(conversationsContract.tui.sessions, (key, name) =>
    resolveProjectRuntimeSource(
      options,
      key.projectId,
      Promise.resolve(parseHostRef(key.host)),
      (client) => client.tuiAgents.sessions.state(undefined, name).asLiveSource()
    )
  );

  const settings = getProviderSettingsService(options.db);
  return createController(conversationsContract, {
    providerSettings: {
      model: settings.model,
      patch: ({ patch, ...key }) => settings.patch(key, patch),
    },
    attachments: {
      prepareLocalFiles: ({ conversationId, sources }, meta) =>
        run(conversationId, (client, target) =>
          prepareTerminalFiles({
            host: target.host,
            sources,
            localFiles: options.terminalFileSources,
            upload: (file) =>
              client.conversations.attachments.upload({ conversationId }, file, callOptions(meta)),
            remove: (attachmentId) =>
              client.conversations.attachments.delete({ conversationId, attachmentId }),
            signal: meta.signal,
            logger: options.logger,
          })
        ),
      upload: ({ conversationId }, file, meta) =>
        run(conversationId, (client) =>
          client.conversations.attachments.upload({ conversationId }, file, callOptions(meta))
        ),
      download: ({ conversationId, attachmentId }, meta) =>
        openAttachmentDownload(options, target(conversationId), attachmentId, callOptions(meta)),
      delete: ({ conversationId, attachmentId }, meta) =>
        run(conversationId, (client) =>
          client.conversations.attachments.delete(
            { conversationId, attachmentId },
            callOptions(meta)
          )
        ),
    },
    getConversations: () => conversationOperations.getConversations(),
    createConversation: (input) =>
      withAttachedProject(options.projects, input.projectId, async () =>
        ok(await conversationOperations.createConversation(input))
      ),
    deleteConversation: async ({ projectId, taskId, conversationId }) => {
      await conversationOperations.deleteConversation(projectId, taskId, conversationId);
      attachedWithoutEnv.delete(conversationId);
      promptEpoch.delete(conversationId);
      options.transcriptCache?.delete(conversationId);
    },
    hydrateConversation: ({ projectId, taskId, conversationId, initialSize }) =>
      withAttachedProject(options.projects, projectId, async () => {
        await conversationOperations.hydrateConversation(
          projectId,
          taskId,
          conversationId,
          initialSize
        );
        return ok<void>();
      }),
    dehydrateConversation: ({ projectId, taskId, conversationId }) =>
      withAttachedProject(options.projects, projectId, async () => {
        await conversationOperations.dehydrateConversation(projectId, taskId, conversationId);
        return ok<void>();
      }),
    renameConversation: ({ conversationId, name }) =>
      conversationOperations.renameConversation(conversationId, name),
    getConversationsForTask: ({ projectId, taskId }) =>
      conversationOperations.getConversationsForTask(projectId, taskId),
    getConversationsForProject: ({ projectId }) =>
      conversationOperations.getConversationsForProject(projectId),
    markConversationSeen: ({ conversationId }) =>
      conversationOperations.markConversationSeen(conversationId),
    listHostConversations: (scope) => conversationOperations.listHostConversations(scope),
    linkConversationToTask: (input) => conversationOperations.linkConversationToTask(input),
    deleteHostConversation: async ({ conversationId }) => {
      await conversationOperations.deleteHostConversation(conversationId);
      attachedWithoutEnv.delete(conversationId);
      promptEpoch.delete(conversationId);
      options.transcriptCache?.delete(conversationId);
    },
    events: conversationWireEvents,
    acp: {
      getCachedHistory: async ({ conversationId }) => {
        if (!options.transcriptCache) return null;
        const [row] = await options.db
          .select({
            sessionId: conversations.providerSessionId,
            lastSessionActivityAt: conversations.lastSessionActivityAt,
          })
          .from(conversations)
          .where(eq(conversations.id, conversationId))
          .limit(1);
        const expectedSessionId = row ? (row.sessionId ?? null) : undefined;
        const snapshot = options.transcriptCache.getSnapshot(conversationId, expectedSessionId);
        if (!snapshot) return null;
        const lastActivityMs = parseTimestampMs(row?.lastSessionActivityAt);
        if (
          snapshot.stale === true ||
          (lastActivityMs !== null && lastActivityMs > snapshot.updatedAt)
        ) {
          return { ...snapshot, stale: true };
        }
        return snapshot;
      },
      setOption: (input, meta) =>
        configurationChanges.run(
          input.conversationId,
          meta.signal ?? new AbortController().signal,
          async () => {
            const runtimeTarget = await target(input.conversationId);
            return withConversationRuntime(
              options,
              Promise.resolve(runtimeTarget),
              async (client): ReturnType<ConversationsHostRuntimesClient['acp']['setOption']> => {
                const records = await client.conversations.records
                  .state(undefined, 'list')
                  .snapshot();
                const record = records.data[input.conversationId];
                if (!record) return acpErr.conversationNotFound(input.conversationId);
                const previous = providerOptionValuesSchema.parse(record.config.options ?? {})[
                  input.configId
                ];
                const persisted = await client.conversations.patchConfig({
                  conversationId: input.conversationId,
                  patch: {},
                  mapPatch: {
                    field: 'options',
                    entries: { [input.configId]: input.value },
                    expected: { [input.configId]: previous },
                  },
                });
                if (!persisted.success)
                  return acpErr.setConfigFailed({
                    name: 'PersistenceError',
                    message: persisted.error.message,
                  });
                if (persisted.data.skippedKeys.includes(input.configId))
                  return acpErr.setConfigFailed({
                    name: 'ConfigurationConflict',
                    message:
                      'This setting changed elsewhere. Select it again to apply your choice.',
                  });
                const restorePreviousOption = async () => {
                  const restored = await client.conversations.patchConfig({
                    conversationId: input.conversationId,
                    patch: {},
                    mapPatch: {
                      field: 'options',
                      entries: { [input.configId]: previous ?? null },
                      expected: { [input.configId]: input.value },
                    },
                  });
                  if (!restored.success)
                    throw new Error(
                      `Could not restore previous conversation setting: ${restored.error.message}`
                    );
                };
                let result: Awaited<ReturnType<typeof client.acp.setOption>>;
                try {
                  result = await client.acp.setOption(input, callOptions(meta));
                } catch (error) {
                  await restorePreviousOption();
                  throw error;
                }
                if (!result.success) {
                  await restorePreviousOption();
                  return result;
                }
                if (runtimeTarget.providerId) {
                  try {
                    await settings.patch(
                      {
                        host: formatHostRef(runtimeTarget.host),
                        providerId: runtimeTarget.providerId,
                      },
                      { transport: 'acp', options: { [input.configId]: input.value } }
                    );
                  } catch (error) {
                    return ok({
                      ...result.data,
                      preferenceSaveError: error instanceof Error ? error.message : String(error),
                    });
                  }
                }
                return result;
              }
            );
          }
        ),
      attach: async ({ conversationId }, meta) => {
        const startPromptEpoch = promptEpoch.get(conversationId) ?? 0;
        const runtimeTarget = await attachTarget(conversationId);
        const input = runtimeTarget.acpInput;
        if (!input) throw missingAcpInputError(runtimeTarget);
        const result = await withConversationRuntime(
          options,
          Promise.resolve(runtimeTarget),
          (client) => client.acp.attach(input, callOptions(meta))
        );
        if (result.success) {
          if (!options.resolveTarget) {
            attachedWithoutEnv.add(conversationId);
          }
          if (
            options.transcriptCache &&
            result.data.unstarted === true &&
            !result.data.hasPendingInitialQueue &&
            (inFlightPrompts.get(conversationId) ?? 0) === 0 &&
            (promptEpoch.get(conversationId) ?? 0) === startPromptEpoch &&
            !options.transcriptCache.getSnapshot(conversationId, result.data.sessionId)
          ) {
            const currentMeta = await readCurrentConversationMeta(
              options,
              conversationId,
              result.data.sessionId
            );
            const lastActivityMs = parseTimestampMs(currentMeta.lastSessionActivityAt);
            const racedWithPrompt =
              (inFlightPrompts.get(conversationId) ?? 0) > 0 ||
              (promptEpoch.get(conversationId) ?? 0) !== startPromptEpoch;
            options.transcriptCache.saveSnapshot({
              conversationId,
              sessionId: result.data.sessionId,
              turns: [],
              nextCursor: null,
              ...(racedWithPrompt ? { stale: true } : {}),
              ...(lastActivityMs !== null
                ? { updatedAt: Math.max(Date.now(), lastActivityMs) }
                : {}),
            });
          }
        }
        return result;
      },
      startSession: async ({ conversationId, mode }, meta) => {
        promptEpoch.set(conversationId, (promptEpoch.get(conversationId) ?? 0) + 1);
        if (mode === 'fresh') {
          options.transcriptCache?.delete(conversationId);
        } else {
          options.transcriptCache?.markStale(conversationId);
        }
        const runtimeTarget = await startTarget(conversationId);
        const input = runtimeTarget.acpInput;
        if (!input) throw missingAcpInputError(runtimeTarget);
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), async (client) => {
          if (attachedWithoutEnv.has(conversationId)) {
            const refreshed = await client.acp.attach(input, callOptions(meta));
            if (!refreshed.success) return refreshed;
            attachedWithoutEnv.delete(conversationId);
          }
          return client.acp.startSession(
            { ...input, mode },
            { ...callOptions(meta), timeoutMs: 0 }
          );
        });
      },
      loadHistory: async (input, meta) => {
        const startPromptEpoch = promptEpoch.get(input.conversationId) ?? 0;
        const runtimeTarget = await target(input.conversationId);
        // Fail closed: only mark a cached snapshot fresh when live session state
        // positively confirms an idle session at the exact loaded revision.
        let sessionVerifiedIdle = false;
        const result = await withConversationRuntime(
          options,
          Promise.resolve(runtimeTarget),
          async (client) => {
            const loaded = await client.acp.loadHistory(input, callOptions(meta));
            if (
              options.transcriptCache &&
              input.before === undefined &&
              input.subagentSessionId === undefined &&
              loaded.success &&
              loaded.data.kind === 'available' &&
              typeof client.acp.session?.state === 'function'
            ) {
              try {
                const sessionSnapshot = await client.acp.session
                  .state({ conversationId: input.conversationId }, 'state')
                  .snapshot();
                const state = sessionSnapshot.data;
                const transcriptMatches =
                  state.transcript !== null &&
                  state.transcript.generation === loaded.data.position.generation &&
                  state.transcript.historyRevision === loaded.data.position.historyRevision &&
                  state.transcript.activeTurn === null;
                sessionVerifiedIdle =
                  transcriptMatches &&
                  !state.isGenerating &&
                  !state.agentTurnActive &&
                  (state.queuedPrompts?.length ?? 0) === 0 &&
                  (state.pendingPermissions?.length ?? 0) === 0 &&
                  (state.backgroundAgentCount ?? 0) === 0;
              } catch {
                sessionVerifiedIdle = false;
              }
            }
            return loaded;
          }
        );
        if (
          options.transcriptCache &&
          input.before === undefined &&
          input.subagentSessionId === undefined &&
          result.success &&
          result.data.kind === 'available'
        ) {
          const currentMeta = await readCurrentConversationMeta(
            options,
            input.conversationId,
            runtimeTarget.sessionId
          );
          const lastActivityMs = parseTimestampMs(currentMeta.lastSessionActivityAt);
          const racedWithPrompt =
            (inFlightPrompts.get(input.conversationId) ?? 0) > 0 ||
            (promptEpoch.get(input.conversationId) ?? 0) !== startPromptEpoch;
          const stale = !sessionVerifiedIdle || racedWithPrompt;
          options.transcriptCache.saveSnapshot({
            conversationId: input.conversationId,
            sessionId: currentMeta.sessionId,
            turns: result.data.turns,
            nextCursor: result.data.nextCursor,
            generation: result.data.position.generation,
            historyRevision: result.data.position.historyRevision,
            ...(stale ? { stale: true } : {}),
            ...(lastActivityMs !== null ? { updatedAt: Math.max(Date.now(), lastActivityMs) } : {}),
          });
        }
        return result;
      },
      terminate: (input, meta) => {
        attachedWithoutEnv.delete(input.conversationId);
        return run(input.conversationId, (client) =>
          client.acp.terminate(input, callOptions(meta))
        );
      },
      sendPrompt: async (input, meta) => {
        const conversationId = input.conversationId;
        promptEpoch.set(conversationId, (promptEpoch.get(conversationId) ?? 0) + 1);
        inFlightPrompts.set(conversationId, (inFlightPrompts.get(conversationId) ?? 0) + 1);
        options.transcriptCache?.markStale(conversationId);
        try {
          if (attachedWithoutEnv.has(conversationId)) {
            let hydration = pendingEnvHydration.get(conversationId);
            if (!hydration) {
              const next: Promise<
                Result<void, AcpAttachError | RuntimeResolveError | ProjectAttachmentError>
              > = (async () => {
                const runtimeTarget = await startTarget(conversationId);
                const fullInput = runtimeTarget.acpInput;
                if (!fullInput) throw missingAcpInputError(runtimeTarget);
                const refreshed = await withConversationRuntime(
                  options,
                  Promise.resolve(runtimeTarget),
                  (client) => client.acp.attach(fullInput, callOptions(meta))
                );
                if (!refreshed.success) return refreshed;
                attachedWithoutEnv.delete(conversationId);
                return ok<void>();
              })().finally(() => {
                if (pendingEnvHydration.get(conversationId) === next) {
                  pendingEnvHydration.delete(conversationId);
                }
              });
              pendingEnvHydration.set(conversationId, next);
              hydration = next;
            }
            const hydrated = await hydration;
            if (!hydrated.success) return hydrated;
          }
          return await run(conversationId, (client) =>
            client.acp.sendPrompt(input, { ...callOptions(meta), timeoutMs: 0 })
          );
        } finally {
          const remaining = (inFlightPrompts.get(conversationId) ?? 1) - 1;
          if (remaining <= 0) {
            inFlightPrompts.delete(conversationId);
          } else {
            inFlightPrompts.set(conversationId, remaining);
          }
        }
      },
      editQueuedPrompt: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.editQueuedPrompt(input, callOptions(meta))
        ),
      deleteQueuedPrompt: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.deleteQueuedPrompt(input, callOptions(meta))
        ),
      changeQueuePromptOrder: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.changeQueuePromptOrder(input, callOptions(meta))
        ),
      cancelTurn: (input, meta) =>
        run(input.conversationId, (client) => client.acp.cancelTurn(input, callOptions(meta))),
      resolvePermission: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.resolvePermission(input, callOptions(meta))
        ),
      exportAcpTranscript: (input, meta) =>
        run(input.conversationId, (client) =>
          client.acp.exportAcpTranscript(input, callOptions(meta))
        ),
      exportRawAcpLog: (input, meta) =>
        run(input.conversationId, (client) => client.acp.exportRawAcpLog(input, callOptions(meta))),
      sessions: acpSessions,
      session: acpSession,
      subagent: acpSubagent,
      terminalOutput: async ({ conversationId, terminalId }) =>
        resolveConversationRuntimeSource(options, target(conversationId), (client) =>
          client.acp.terminalOutput.handle({ terminalId }).asLiveSource()
        ),
    },
    tui: {
      startSession: (input, meta) =>
        run(input.conversationId, (client) =>
          client.tuiAgents.startSession(input, callOptions(meta))
        ),
      resume: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.resume(input, callOptions(meta))),
      stop: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.stop(input, callOptions(meta))),
      delete: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.delete(input, callOptions(meta))),
      kill: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.kill(input, callOptions(meta))),
      sendInput: async (input, meta) => {
        const runtimeTarget = await target(input.conversationId);
        return withConversationRuntime(options, Promise.resolve(runtimeTarget), async (client) => {
          const result = await client.tuiAgents.sendInput(input, callOptions(meta));
          if (result.success && input.data.includes('\r')) {
            await hooks.recordTuiInput(runtimeTarget);
          }
          return result;
        });
      },
      resize: (input, meta) =>
        run(input.conversationId, (client) => client.tuiAgents.resize(input, callOptions(meta))),
      output: async ({ conversationId }) =>
        resolveConversationRuntimeSource(options, target(conversationId), (client) =>
          client.tuiAgents.output.handle({ conversationId }).asLiveSource()
        ),
      sessions: tuiSessions,
    },
  });
}

function createDefaultRuntimeHooks(
  options: Pick<CreateConversationsWireControllerOptions, 'telemetry'>
): ConversationRuntimeHooks {
  const { telemetry } = options;
  return {
    // Recency is a host fact now: the runtime's activity report feeds
    // `lastSessionActivityAt` and convergence caches it — only telemetry stays client-side.
    async recordTuiInput(target) {
      if (target.providerId) {
        telemetry.capture('agent_run_started', {
          provider: target.providerId,
          project_id: target.projectId,
          task_id: target.taskId,
          conversation_id: target.conversationId,
        });
      }
    },
  };
}

function missingAcpInputError(target: ConversationRuntimeTarget): Error {
  if (target.conversationType === 'acp' && !target.workspacePath) {
    return new Error(
      `Workspace for conversation '${target.conversationId}' is not provisioned yet`
    );
  }
  return new Error(`Conversation '${target.conversationId}' is not an ACP conversation`);
}

async function resolveConversationRouteTarget(
  conversationId: string,
  workspaceIdentity: WorkspaceIdentityResolver,
  db: AppDb
): Promise<ConversationRouteTarget> {
  const [row] = await db
    .select({
      projectId: conversations.projectId,
      taskId: conversations.taskId,
      providerId: conversations.provider,
      sessionId: conversations.providerSessionId,
      config: conversations.config,
      type: conversations.type,
      workspaceId: tasks.workspaceId,
    })
    .from(conversations)
    .leftJoin(
      tasks,
      and(eq(tasks.id, conversations.taskId), eq(tasks.projectId, conversations.projectId))
    )
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!row) throw new Error(`Conversation '${conversationId}' was not found`);
  if (row.projectId === null || row.taskId === null) {
    // Sessions run inside task surfaces; unlinked mirror rows have no runtime target.
    throw new Error(`Conversation '${conversationId}' has no task link`);
  }

  const identity = row.workspaceId ? await workspaceIdentity.resolve(row.workspaceId) : null;
  return {
    conversationId,
    projectId: row.projectId,
    taskId: row.taskId,
    conversationType: row.type === 'acp' ? 'acp' : 'pty',
    providerId: row.providerId,
    sessionId: row.sessionId,
    workspaceId: row.workspaceId ?? undefined,
    workspacePath: identity?.path,
    config: row.config,
    host: identity?.host ?? LOCAL_HOST_REF,
  };
}

async function resolveConversationAttachTarget(
  conversationId: string,
  workspaceIdentity: WorkspaceIdentityResolver,
  db: AppDb
): Promise<ConversationRuntimeTarget> {
  const route = await resolveConversationRouteTarget(conversationId, workspaceIdentity, db);
  const acpConfig = route.config?.type === 'acp' ? route.config : undefined;
  // The runtime owns consumption. A provider pointer alone does not prove dispatch.
  const initialQueue = acpConfig?.initialQueue?.length ? acpConfig.initialQueue : undefined;
  const acpInput =
    route.conversationType === 'acp' && route.workspacePath && route.providerId
      ? {
          conversationId,
          providerId: route.providerId,
          cwd: route.workspacePath,
          sessionId: route.sessionId,
          options: acpConfig?.options,
          ...(initialQueue && { initialQueue }),
        }
      : undefined;

  return {
    ...route,
    acpInput,
  };
}

async function resolveConversationStartTarget(
  conversationId: string,
  workspaceIdentity: WorkspaceIdentityResolver,
  db: AppDb,
  getProviderEnv: ((providerId: string) => Promise<Record<string, string> | undefined>) | undefined,
  sessionLaunchContexts: Pick<TaskSessionLaunchContextResolver, 'resolve'>
): Promise<ConversationRuntimeTarget> {
  const route = await resolveConversationRouteTarget(conversationId, workspaceIdentity, db);
  const acpConfig = route.config?.type === 'acp' ? route.config : undefined;
  // The runtime owns consumption. A provider pointer alone does not prove dispatch.
  const initialQueue = acpConfig?.initialQueue?.length ? acpConfig.initialQueue : undefined;
  // Resolve the ACP agent environment in main from provider and project/task settings. The
  // renderer supplies only a conversation id and cannot inject spawn variables.
  const [providerEnv, launchContext] = await Promise.all([
    route.providerId && getProviderEnv ? getProviderEnv(route.providerId) : undefined,
    route.conversationType === 'acp' && route.workspacePath
      ? sessionLaunchContexts.resolve({
          projectId: route.projectId,
          taskId: route.taskId,
          ...(route.workspaceId ? { workspaceId: route.workspaceId } : {}),
        })
      : undefined,
  ]);
  if (launchContext && !launchContext.success) {
    throw new Error(`Could not resolve task session launch context: ${launchContext.error.type}`);
  }
  const processEnv = {
    ...(providerEnv ?? {}),
    ...(launchContext?.success ? launchContext.data.env : {}),
  };
  const acpInput =
    route.conversationType === 'acp' && route.workspacePath && route.providerId
      ? {
          conversationId,
          providerId: route.providerId,
          cwd: route.workspacePath,
          sessionId: route.sessionId,
          options: acpConfig?.options,
          ...(initialQueue && { initialQueue }),
          ...(Object.keys(processEnv).length > 0 ? { env: processEnv } : {}),
        }
      : undefined;

  return {
    ...route,
    acpInput,
  };
}

async function withConversationRuntime<T, E, TTarget extends ConversationRouteTarget>(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<TTarget>,
  work: (client: ConversationsHostRuntimesClient, target: TTarget) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError | ProjectAttachmentError>> {
  const target = await targetPromise;
  return withAttachedProject(options.projects, target.projectId, async () => {
    const result = await options.runtimes.client(target.host);
    if (!result.success) return err(result.error);
    return await work(result.data, target);
  });
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}

async function resolveConversationRuntimeSource(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<ConversationRouteTarget>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const target = await targetPromise;
  return resolveProjectRuntimeSource(
    options,
    target.projectId,
    Promise.resolve(target.host),
    source
  );
}

async function resolveProjectRuntimeSource(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  projectId: string,
  hostPromise: Promise<HostRef>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  requireAttachedProjectOrThrow(options.projects, projectId);
  return resolveRuntimeSource(options.runtimes, hostPromise, source);
}

async function resolveRuntimeSource(
  runtimes: ConversationsRuntimeBroker,
  hostPromise: Promise<HostRef>,
  source: (client: ConversationsHostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const result = await runtimes.client(await hostPromise);
  if (!result.success) throwConversationsRuntimeResolveError(result.error);
  return source(result.data);
}

async function openAttachmentDownload(
  options: Pick<CreateConversationsWireControllerOptions, 'projects' | 'runtimes'>,
  targetPromise: Promise<ConversationRouteTarget>,
  attachmentId: string,
  call: { signal?: AbortSignal }
) {
  const target = await targetPromise;
  return withAttachedProject(options.projects, target.projectId, async () => {
    const runtime = await options.runtimes.client(target.host);
    if (!runtime.success) return err(runtime.error);
    const result = await runtime.data.conversations.attachments.download(
      { conversationId: target.conversationId, attachmentId },
      call
    );
    if (!result.success) return result;
    return {
      success: true as const,
      data: { meta: result.data.meta, source: result.data.chunks() },
    };
  });
}

const SQLITE_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const normalized = SQLITE_UTC_TIMESTAMP_RE.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readCurrentConversationMeta(
  options: Pick<CreateConversationsWireControllerOptions, 'db' | 'resolveTarget'>,
  conversationId: string,
  fallbackSessionId: string | null
): Promise<{ sessionId: string | null; lastSessionActivityAt: string | null }> {
  if (options.resolveTarget) {
    return { sessionId: fallbackSessionId, lastSessionActivityAt: null };
  }
  try {
    const [row] = await options.db
      .select({
        providerSessionId: conversations.providerSessionId,
        lastSessionActivityAt: conversations.lastSessionActivityAt,
      })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    return row
      ? {
          sessionId: row.providerSessionId,
          lastSessionActivityAt: row.lastSessionActivityAt ?? null,
        }
      : { sessionId: fallbackSessionId, lastSessionActivityAt: null };
  } catch {
    return { sessionId: fallbackSessionId, lastSessionActivityAt: null };
  }
}
