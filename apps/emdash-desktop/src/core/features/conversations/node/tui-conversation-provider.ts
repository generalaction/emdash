import type { GitCredentialsSessionSpec } from '@emdash/core/primitives/git-credentials/api';
import type { HostRef } from '@emdash/core/primitives/host/api';
import type { TuiAgentStartInput } from '@emdash/core/runtimes/tui-agents/api';
import { and, eq, isNull, ne, or } from 'drizzle-orm';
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

type LatestSessionResume = {
  /** Where the provider looks for the latest session: the folder, or every folder of the host. */
  scope: 'folder' | 'host';
  /** Whether a native id, once captured, is resumed by name instead of the latest session. */
  resumesNativeId: boolean;
};

/**
 * Providers whose resume reopens the latest session (`--continue`) when it cannot name one. That
 * session may be another conversation's, so beside one the resume starts fresh instead.
 *
 * Kilo Code, MiMo Code and OpenCode report a native id and resume it by name; only until then are
 * they guarded. The others never name a session (Emdash captures no id of theirs), so beside a
 * sibling they start empty on every reopen: the price of never opening the sibling's session in
 * this conversation. Alone they resume as before. Continue's `--resume` reopens the latest session
 * of the host whatever its folder, so every other Continue conversation of the host is a sibling.
 */
const PROVIDER_CONTINUES_LATEST_SESSION = new Map<string, LatestSessionResume>([
  ['bob', { scope: 'folder', resumesNativeId: false }],
  ['continue', { scope: 'host', resumesNativeId: false }],
  ['devin', { scope: 'folder', resumesNativeId: false }],
  ['hermes', { scope: 'folder', resumesNativeId: false }],
  ['kilocode', { scope: 'folder', resumesNativeId: true }],
  ['letta', { scope: 'folder', resumesNativeId: false }],
  ['mimocode', { scope: 'folder', resumesNativeId: true }],
  ['opencode', { scope: 'folder', resumesNativeId: true }],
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
    const latestSession = PROVIDER_CONTINUES_LATEST_SESSION.get(conversation.providerId);
    if (
      agentSession.isResuming &&
      latestSession &&
      // The conversation's own id stands in for a native one that was never captured.
      (agentSession.sessionId === conversation.id || !latestSession.resumesNativeId) &&
      (await this.hasSibling(conversation, latestSession.scope))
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

  /**
   * Another live conversation of the provider on this host: in the folder this one runs in, or in
   * any folder when the provider's latest session is the host's. Conversations of archived tasks
   * count too: their session can still be the latest one.
   */
  private async hasSibling(
    { id, providerId }: Conversation,
    scope: LatestSessionResume['scope']
  ): Promise<boolean> {
    const onThisHost =
      this.host.type === 'remote'
        ? eq(conversations.sshConnectionId, this.host.id)
        : // Rows of a deleted machine stay remote but lose their connection: they are not local.
          and(eq(conversations.location, 'local'), isNull(conversations.sshConnectionId));
    const siblings = await this.dependencies.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.provider, providerId),
          ne(conversations.id, id),
          liveConversations(),
          or(
            scope === 'host' ? onThisHost : and(eq(conversations.cwd, this.taskPath), onThisHost),
            // Rows without a recorded folder: a task's conversations share its folder and host. The
            // row's own host is not checked, as v1.2.0 to v1.2.6 imported remote ones as local.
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
    const effectiveInitialPrompt = mode === 'start' ? initialPrompt : undefined;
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
