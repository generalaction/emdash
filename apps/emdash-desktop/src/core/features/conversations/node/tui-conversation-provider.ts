import type { GitCredentialsSessionSpec } from '@emdash/core/primitives/git-credentials/api';
import type { HostRef } from '@emdash/core/primitives/host/api';
import type { TuiAgentStartInput } from '@emdash/core/runtimes/tui-agents/api';
import { and, eq, isNull, ne, or } from 'drizzle-orm';
import { getPlugin, isValidProviderId } from '@core/features/agents/api/node/plugin-registry';
import {
  conversationRegistryTable as conversations,
  liveConversations,
} from '@core/features/conversations/api/node/registry';
import type {
  ConversationProvider,
  EnsureConversationSessionRequest,
  EnsureConversationSessionResult,
} from '@core/features/conversations/api/node/types';
import type { TaskSessionLaunchContextSource } from '@core/features/tasks/api/node/task-session-launch-context';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';
import type { Conversation } from '@core/primitives/conversations/api';
import { makePtySessionId } from '@core/primitives/pty/api';
import type { AppDb } from '@core/services/app-db/node/db';
import type { TuiAgentsRuntimeClient } from '@core/services/runtime-broker/api/clients';

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const PROVIDER_SESSION_ID_REQUIRED_FOR_RESUME = new Set([
  'amp',
  'antigravity',
  'codex',
  'commandcode',
  'cursor',
  'droid',
  'goose',
  'oh-my-pi',
  'pi',
  'prime-agent',
]);

export type TuiConversationProviderOptions = {
  host: HostRef;
  tuiAgents: TuiAgentsRuntimeClient;
  projectId: string;
  taskId: string;
  taskPath: string;
  launchContextSource: TaskSessionLaunchContextSource;
};

export type TuiConversationProviderDependencies = {
  db: AppDb;
  getProviderConfig(providerId: string): Promise<ProviderCustomConfig | undefined>;
  getTaskSettings(): Promise<{ autoTrustWorktrees: boolean }>;
  getTerminalColorEnv(): Promise<Record<string, string>>;
  /**
   * Per-session git credential behavior from the project's "agent git
   * credentials" setting (spec: github-git-settings §4); constructed into the
   * session env by the tui-agents runtime through the blessed builder.
   */
  resolveSessionGitCredentials(params: {
    sessionId: string;
    projectId: string;
    host: HostRef;
  }): Promise<GitCredentialsSessionSpec | undefined>;
};

function parseExtraArgs(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value.trim().split(/\s+/);
}

export class TuiConversationProvider implements ConversationProvider {
  private readonly projectId: string;
  private readonly taskId: string;
  private readonly taskPath: string;
  private readonly host: HostRef;
  private readonly tuiAgents: TuiAgentsRuntimeClient;
  private readonly launchContextSource: TaskSessionLaunchContextSource;

  constructor(
    options: TuiConversationProviderOptions,
    private readonly dependencies: TuiConversationProviderDependencies
  ) {
    this.projectId = options.projectId;
    this.taskId = options.taskId;
    this.taskPath = options.taskPath;
    this.host = options.host;
    this.tuiAgents = options.tuiAgents;
    this.launchContextSource = options.launchContextSource;
  }

  async ensureSession({
    conversation,
    mode,
    initialSize = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS },
    initialPrompt,
  }: EnsureConversationSessionRequest): Promise<EnsureConversationSessionResult> {
    let agentSession = resolveAgentSession(conversation, mode);
    if (
      agentSession.isResuming &&
      resumesLatestSession(conversation, agentSession.sessionId) &&
      (await this.hasSiblingInFolder(conversation))
    ) {
      // The latest session may be the sibling's.
      agentSession = { sessionId: conversation.id, isResuming: false };
    }
    const input = await this.buildStartInput(
      conversation,
      initialSize,
      mode,
      initialPrompt,
      agentSession
    );
    const result = agentSession.isResuming
      ? await this.tuiAgents.resume(input)
      : await this.tuiAgents.startSession(input);
    if (!result.success) {
      throw new Error(`TUI session failed to start: ${JSON.stringify(result.error)}`);
    }
    return { outcome: result.data.outcome };
  }

  async detachSession(_conversationId: string): Promise<void> {
    // Output subscriptions are passive; explicit control and workspace teardown own PTY lifetime.
  }

  async stopSession(conversationId: string): Promise<void> {
    await this.tuiAgents.stop({ conversationId });
  }

  async deleteSession(conversationId: string): Promise<void> {
    await this.tuiAgents.delete({ conversationId });
  }

  async destroyAll(): Promise<void> {
    const rows = await this.dependencies.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.taskId, this.taskId), eq(conversations.type, 'pty')));
    await Promise.all(rows.map((row) => this.stopSession(row.id)));
  }

  async detachAll(): Promise<void> {
    // Runtime leases are held by renderer output bindings; no provider-owned PTY to detach.
  }

  /** Another live conversation of the provider in the folder this one runs in. */
  private async hasSiblingInFolder({ id, providerId }: Conversation): Promise<boolean> {
    const onThisHost =
      this.host.type === 'remote'
        ? eq(conversations.sshConnectionId, this.host.id)
        : isNull(conversations.sshConnectionId);
    const siblings = await this.dependencies.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.provider, providerId),
          ne(conversations.id, id),
          liveConversations(),
          or(
            and(eq(conversations.cwd, this.taskPath), onThisHost),
            // Rows from before folders were recorded: the task's conversations share its folder.
            and(isNull(conversations.cwd), eq(conversations.taskId, this.taskId))
          )
        )
      )
      .limit(1);
    return siblings.length > 0;
  }

  private async buildStartInput(
    conversation: Conversation,
    initialSize: { cols: number; rows: number },
    mode: 'start' | 'resume',
    initialPrompt: string | undefined,
    agentSession: AgentSession
  ): Promise<TuiAgentStartInput> {
    const effectiveInitialPrompt =
      !agentSession.isResuming && mode === 'start' ? initialPrompt : undefined;
    const sessionId = makePtySessionId(this.projectId, this.taskId, conversation.id);
    const [providerConfig, taskSettings, colorEnv, launchContext, gitCredentials] =
      await Promise.all([
        this.dependencies.getProviderConfig(conversation.providerId),
        conversation.autoApprove === true
          ? Promise.resolve(undefined)
          : this.dependencies.getTaskSettings(),
        this.dependencies.getTerminalColorEnv(),
        this.launchContextSource.resolve(),
        this.dependencies.resolveSessionGitCredentials({
          sessionId,
          projectId: this.projectId,
          host: this.host,
        }),
      ]);
    if (!launchContext.success) {
      throw new Error(`Could not resolve task session launch context: ${launchContext.error.type}`);
    }
    const isUntrustedForkPr =
      launchContext.data.workspaceConfig?.git.kind === 'pr-branch' &&
      launchContext.data.workspaceConfig.git.isFork === true;
    const trustWorkspace =
      !isUntrustedForkPr &&
      (conversation.autoApprove === true ||
        (taskSettings?.autoTrustWorktrees === true && !launchContext.data.teamConfigBlocked));
    const providerVars = {
      ...(providerConfig?.env ?? {}),
      ...colorEnv,
      ...launchContext.data.env,
    };

    return {
      conversationId: conversation.id,
      providerId: conversation.providerId,
      cwd: this.taskPath,
      sessionId: agentSession.isResuming ? agentSession.sessionId : null,
      // Fresh spawns declare the emdash-chosen resume handle (resolveAgentSession falls
      // back to the conversation id), so the index learns it at spawn (spec §3.1).
      chosenSessionId: agentSession.isResuming ? null : agentSession.sessionId,
      model: conversation.model ?? null,
      initialPrompt: effectiveInitialPrompt,
      autoApprove: conversation.autoApprove ?? false,
      trustWorkspace,
      extraArgs: parseExtraArgs(providerConfig?.extraArgs),
      providerVars,
      gitCredentials,
      cols: initialSize.cols,
      rows: initialSize.rows,
      shellSetup: launchContext.data.shellSetup,
      tmux: launchContext.data.tmux ? { identity: sessionId } : undefined,
    };
  }
}

type AgentSession = { sessionId: string; isResuming: boolean };

/**
 * Whether the provider's resume command would reopen the latest session in the folder: it names no
 * session, yet differs from a new start. Read from the command the runtime will build, so it holds
 * for every provider, including those that ignore a session id they are given.
 */
export function resumesLatestSession(
  { id, providerId }: Pick<Conversation, 'id' | 'providerId'>,
  sessionId: string
): boolean {
  if (!isValidProviderId(providerId)) return false;
  const { prompt } = getPlugin(providerId).behavior;
  if (!prompt) return false;
  const base = { cli: providerId, autoApprove: false, model: '' };
  const resume = prompt.buildCommand({
    ...base,
    isResuming: true,
    sessionId: id,
    providerSessionId: sessionId,
  }).args;
  if (resume.some((arg) => arg.includes(sessionId) || arg.includes(id))) return false;
  // No conversation id here, so that a new session's own id is not taken for a difference.
  const start = prompt.buildCommand({ ...base, isResuming: false }).args;
  return resume.join('\0') !== start.join('\0');
}

function resolveAgentSession(conversation: Conversation, mode: 'start' | 'resume'): AgentSession {
  const isResuming = mode === 'resume';
  const nativeSessionId = conversation.sessionId;
  const hasNativeSessionId = Boolean(nativeSessionId) && nativeSessionId !== conversation.id;
  if (PROVIDER_SESSION_ID_REQUIRED_FOR_RESUME.has(conversation.providerId) && isResuming) {
    if (hasNativeSessionId) return { sessionId: nativeSessionId!, isResuming: true };
    return { sessionId: conversation.id, isResuming: false };
  }
  if (isResuming && hasNativeSessionId) return { sessionId: nativeSessionId!, isResuming };
  return { sessionId: conversation.id, isResuming };
}
