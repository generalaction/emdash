import { err, ok, type Result, type Serializable } from '@emdash/shared';
import { KeyedMutex } from '@emdash/shared/concurrency';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import { LiveLogSource } from '@emdash/wire/live';
import { type LiveSource } from '@emdash/wire/rpc';
import { peek } from '@emdash/wire/state';
import { currentAgentEnvPlatform, mergeAgentEnvLayers } from '#primitives/agent-env/api';
import { passesThroughCmd } from '#primitives/exec/api';
import { planExecutableLaunch } from '#primitives/exec/node';
import { applyGitCredentialsToEnv } from '#primitives/git-credentials/api';
import type {
  PersistedTuiAgentStartInput,
  TuiAgentStartInput,
  TuiInputError,
  TuiResumeOutcome,
  TuiResumeError,
  TuiSessionControlError,
  TuiSessionState,
  TuiStartOutcome,
  TuiStartError,
} from '#runtimes/tui-agents/api';
import { persistedTuiAgentStartInputSchema } from '#runtimes/tui-agents/api';
import { TuiHookPipeline } from '#runtimes/tui-agents/node/hooks/hook-pipeline';
import { TuiHookServer } from '#runtimes/tui-agents/node/hooks/hook-server';
import {
  createTuiAgentStatesLiveModel,
  createTuiAgentStatesListModel,
  createTuiSessionsLiveModel,
  createTuiSessionsListModel,
  produceCell,
  type TuiAgentStatesLiveModel,
  type TuiAgentStatesListModel,
  type TuiSessionsLiveModel,
  type TuiSessionsListModel,
} from '#runtimes/tui-agents/node/state/live-models';
import { TuiWorkspaceTrust } from '#runtimes/tui-agents/node/trust/workspace-trust';
import type { AgentCommand, ResolvedTuiProvider } from '#services/agent-plugins/api/plugins';
import { AgentHookInstaller } from '#services/agent-plugins/node';
import {
  noopConversationLifecycleReporter,
  type ConversationLifecycleReporter,
} from '#services/conversation-reports/node';
import { SessionGitCredentialChannels } from '#services/git-credential-channels/node';
import {
  decodeLegacyTmuxSessionName,
  killTmuxSession,
  TmuxCommandTimeoutError,
  listTmuxSessionActivity,
  logLocalPtySpawnWarnings,
  makeLegacyTmuxSessionName,
  makeTmuxSessionName,
  PtyRegistry,
  resolveLocalPtySpawn,
  resolveTmuxSession,
  tmuxIdentityActivityKey,
  type PtyExitInfo,
  type PtyProcess,
  type PtySession,
  type PtySpawnSpec,
  withUtf8Locale,
  workspaceLabel,
  XTERM_PTY_DEFAULT_ENV,
} from '#services/pty/api';
import { resolveTerminalShell } from '#services/pty/node';
import {
  SESSION_IDLE_MS,
  type ActivityFields,
  type ConversationSessionLifecycle,
  type SessionSnapshotJudgment,
} from '#services/session-lifecycle/api';
import type { EvictOptions } from '#services/session-lifecycle/api';
import { createSessionLifecycle } from '#services/session-lifecycle/node';
import { TuiAgentStates } from './agent-state';
import {
  fitsCmdLine,
  spillLargePrompt,
  spillPromptForCmd,
  type PromptSpillResult,
} from './prompt-spill';
import type { TuiAgentsRuntimeDeps, TuiSessionConfig } from './types';

const RESUME_FALLBACK_WINDOW_MS = 3_000;

/** A start or resume waiting for its key's launch mutex; a later delete or stop cancels it. */
interface QueuedLaunch {
  cancelled: boolean;
}
const RESPAWN_DELAY_MS = 500;
const MAX_UNEXPECTED_RESPAWNS = 1;
/**
 * Providers whose resume, when it names no session, reopens the latest one of the host whatever
 * its folder (`cn --resume`): every conversation of theirs in this runtime is a sibling.
 */
const LATEST_SESSION_SPANS_HOST: ReadonlySet<string> = new Set(['continue']);
/** node-pty takes a 16-bit signed count on Windows and unsigned on Unix. */
const MAX_TERMINAL_DIMENSION = 32_767;

function isTerminalDimension(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_DIMENSION;
}
const BUSY_OUTPUT_WINDOW_MS = 60_000;
const PROMPT_SPILL_CLEANUP_TIMEOUT_MS = 5_000;
/**
 * How long ending a session waits for its starting tmux client to attach. The launcher creates
 * the tmux session in a subshell that ignores signals, so ending the client before it attaches
 * leaves a session that appears only after the teardown has looked for it.
 */
export const TMUX_LAUNCH_TIMEOUT_MS = 5_000;

type TuiAgentSession = {
  output: LiveLogSource;
  pty: PtySession | null;
  provider: ResolvedTuiProvider | null;
  /** True when installed start hooks + hook server are expected to drive working status. */
  startHooksActive: boolean;
};

type RetainedOutput = {
  source: LiveLogSource;
  subscribers: number;
};

export class TuiAgentsRuntime {
  private readonly registry: PtyRegistry;
  private readonly launchMutex = new KeyedMutex();
  private readonly sessions = new Map<string, TuiAgentSession>();
  private readonly logs = new Map<string, RetainedOutput>();
  private readonly configs = new Map<string, TuiSessionConfig>();
  private readonly generations = new Map<string, number>();
  /** Evictions still running their steps, by key. */
  private readonly evictions = new Map<string, Promise<void>>();
  /** tmux kills started by `stopSession` that have not finished, by key. */
  private readonly stopTeardowns = new Map<string, Promise<void>>();
  /** Tmux clients being spawned, or that have neither attached nor exited, by key. */
  private readonly tmuxLaunches = new Map<string, Promise<void>>();
  /** Keys whose launch has claimed a generation and not yet finished. */
  private readonly launching = new Set<string>();
  /** Starts and resumes waiting for the key's launch mutex. */
  private readonly queuedLaunches = new Map<string, Set<QueuedLaunch>>();
  /**
   * The last size a view sent for each conversation. A view sends a size once, so every later
   * PTY of the conversation (start, restart, respawn) starts at it, not at the start estimate.
   * Kept only while a session, a view or a launch holds the conversation (and until deleted).
   */
  private readonly viewSizes = new Map<string, { cols: number; rows: number }>();
  // Never reset, so a restarted key can never reuse a number an older spawn still holds.
  private lastGeneration = 0;
  readonly sessionsLiveModel: TuiSessionsLiveModel;
  readonly agentStatesLiveModel: TuiAgentStatesLiveModel;
  private readonly sessionsList: TuiSessionsListModel;
  private readonly agentStatesList: TuiAgentStatesListModel;
  private readonly agentStates: TuiAgentStates;
  private readonly hookInstaller: AgentHookInstaller;
  private readonly hookServer: TuiHookServer;
  private readonly hookPipeline: TuiHookPipeline;
  private readonly workspaceTrust: TuiWorkspaceTrust;
  private readonly clock: Clock;
  private readonly lifecycle: ConversationSessionLifecycle;
  private tmuxActivity = new Map<string, number>();
  private readonly unexpectedRespawns = new Map<string, number>();
  /**
   * Where each conversation started an agent since the runtime started. Kept past a stop, an idle
   * eviction and a deletion: the agent keeps the session, which can still be its latest one.
   */
  private readonly launchFolders = new Map<string, { providerId: string; cwd: string }>();
  /** Each start's prompt file, with the prompt and line kind it was written for. */
  private readonly promptSpills = new Map<
    string,
    PromptSpillResult & { source: string; throughCmd: boolean }
  >();
  /**
   * The session's tmux side can outlive the pty client; output inside tmux is
   * invisible to the activity tracker, so `busy` keeps such sessions alive for
   * the same window the idle policy grants tracker output.
   */
  private readonly tmuxKeepAliveMs: number;
  private readonly reports: ConversationLifecycleReporter;
  private readonly gitCredentialChannels: SessionGitCredentialChannels;

  constructor(private readonly deps: TuiAgentsRuntimeDeps) {
    this.reports = deps.conversationReports ?? noopConversationLifecycleReporter;
    this.gitCredentialChannels = new SessionGitCredentialChannels(
      deps.releaseGitCredentialChannel ?? (async () => {}),
      deps.logger
    );
    this.registry = new PtyRegistry(deps.spawner);
    this.clock = deps.clock ?? systemClock;
    this.sessionsLiveModel = createTuiSessionsLiveModel();
    this.agentStatesLiveModel = createTuiAgentStatesLiveModel();
    this.sessionsList = createTuiSessionsListModel(this.sessionsLiveModel);
    this.agentStatesList = createTuiAgentStatesListModel(this.agentStatesLiveModel);
    this.agentStates = new TuiAgentStates(
      this.sessionsList,
      this.agentStatesList,
      () => this.clock.now(),
      (conversationId, providerSessionId) => {
        this.lifecycle.saveIntent(conversationId);
        // Hook-driven session-id capture reports through the same surface as ACP rebinds.
        this.lifecycle.providerSessionId({ conversationId, providerSessionId });
      },
      (conversationId) => {
        this.lifecycle.saveIntent(conversationId);
      }
    );
    this.hookInstaller = new AgentHookInstaller({ agentHost: deps.agentHost, logger: deps.logger });
    this.workspaceTrust = new TuiWorkspaceTrust({
      agentHost: deps.agentHost,
      logger: deps.logger,
    });
    this.hookPipeline = new TuiHookPipeline({
      getConversationConfig: (conversationId) => {
        const config = this.configs.get(conversationId);
        if (!config) return null;
        return {
          conversationId,
          providerId: config.input.providerId,
        };
      },
      getProvider: (providerId) => this.deps.agentHost.resolveTuiProvider(providerId),
      applyCanonicalEvent: (conversationId, providerId, event) =>
        this.agentStates.applyCanonicalEvent(conversationId, providerId, event),
      logger: deps.logger,
    });
    this.hookServer = new TuiHookServer((raw) => this.hookPipeline.handle(raw), deps.logger);
    const sessionPolicy = deps.lifecycle?.session ?? { kind: 'always' as const };
    this.tmuxKeepAliveMs =
      sessionPolicy.kind === 'idle-after' ? sessionPolicy.outputMs : SESSION_IDLE_MS;
    this.lifecycle = createSessionLifecycle<PersistedTuiAgentStartInput, void>({
      name: 'TuiAgentsRuntime',
      logger: deps.logger,
      clock: this.clock,
      idlePolicy: sessionPolicy,
      sweepIntervalMs: deps.lifecycle?.sweepIntervalMs,
      beforeSweep: async () => {
        if (sessionPolicy.kind === 'always') return;
        if ((this.deps.platform ?? process.platform) === 'win32') {
          this.tmuxActivity = new Map();
          return;
        }
        // Skip the tmux subprocess entirely when nothing is tracked; the sweep
        // below iterates the same (empty) config set.
        if (this.configs.size === 0) {
          this.tmuxActivity = new Map();
          return;
        }
        this.tmuxActivity = await listTmuxSessionActivity(this.deps.exec);
      },
      entries: () => this.configs.keys(),
      snapshot: (conversationId, activity) => this.lifecycleSnapshot(conversationId, activity),
      syncListEntry: (conversationId, activity) =>
        this.syncSessionActivity(conversationId, activity),
      deactivate: async (conversationId, cause) => {
        await this.deactivateSession(conversationId, cause);
      },
      evictSteps: [
        {
          name: 'generation',
          run: (key) => {
            // Deleting (not bumping) both cancels in-flight spawns and clears the key.
            this.generations.delete(key);
          },
        },
        {
          name: 'unexpected-respawns',
          run: (key) => {
            this.unexpectedRespawns.delete(key);
          },
        },
        {
          name: 'tmux-session',
          run: async (key) => {
            await this.tmuxLaunchSettled(key);
            await this.killTmuxForConfig(this.configs.get(key));
          },
        },
        {
          name: 'pty-registry',
          run: (key) => {
            this.registry.dispose(key);
          },
        },
        {
          name: 'prompt-spill',
          run: (key) => this.cleanupPromptSpill(key),
        },
        { name: 'git-credential-channel', run: (key) => this.gitCredentialChannels.release(key) },
        {
          name: 'config',
          run: (key) => {
            this.configs.delete(key);
          },
        },
        {
          name: 'log',
          run: (key) => {
            const log = this.logs.get(key);
            log?.source.reseed();
            // Keep the source identity while clients observe it. A replacement
            // process must publish to those same subscriptions.
            if (!log?.subscribers) this.logs.delete(key);
          },
        },
        {
          name: 'retained-session',
          run: (key) => {
            this.sessions.delete(key);
          },
        },
        {
          name: 'sessions-list-entry',
          run: (key) => {
            produceCell(this.sessionsList.states.list, (draft) => {
              delete draft[key];
            });
          },
        },
        { name: 'agent-state', run: (key) => this.agentStates.clear(key) },
      ],
      conversation: {
        intents: deps.intents,
        reports: deps.conversationReports,
        activePayload: (conversationId) => {
          const config = this.configs.get(conversationId);
          if (!config) return null;
          const { initialPrompt: _initialPrompt, ...persisted } = config.input;
          const sessionId = this.currentProviderSessionId(conversationId, config.input.sessionId);
          const lastAgentState = this.agentStates.current(conversationId);
          return {
            payload: { ...persisted, sessionId, lastAgentState } as unknown as Serializable,
            sessionId,
          };
        },
        reconcile: {
          precheck: async () => {
            if ((this.deps.platform ?? process.platform) === 'win32') {
              this.tmuxActivity = new Map();
              return { ctx: undefined };
            }
            try {
              // The prefetch doubles as the gate's liveness table; a listing
              // failure vetoes the whole run (intents stay untouched).
              this.tmuxActivity = await listTmuxSessionActivity(this.deps.exec);
              return { ctx: undefined };
            } catch (error) {
              return { veto: true as const, error };
            }
          },
          parse: (intent) => {
            const parsed = persistedTuiAgentStartInputSchema.safeParse(intent.payload);
            if (!parsed.success) return { suspend: 'reconcile-failed' };
            if (parsed.data.lastAgentState) {
              this.agentStates.restore(parsed.data.lastAgentState);
            }
            return { input: this.normalizePersistedInput(parsed.data) };
          },
          gate: (input) => {
            if (tmuxActivityForInput(this.tmuxActivity, input) === undefined) {
              return { suspend: 'process-lost' };
            }
            return { ok: true as const };
          },
          resume: (input) => this.resumeSession(input),
        },
      },
    });
  }

  async startSession(
    input: TuiAgentStartInput
  ): Promise<Result<{ outcome: TuiStartOutcome }, TuiStartError>> {
    input = this.normalizePlatformInput(input);
    return this.gitCredentialChannels.handIn(input.gitCredentials, () =>
      this.startSessionExclusive(input)
    );
  }

  private async startSessionExclusive(
    input: TuiAgentStartInput
  ): Promise<Result<{ outcome: TuiStartOutcome }, TuiStartError>> {
    return this.launchSessionExclusive(input, false) as Promise<
      Result<{ outcome: TuiStartOutcome }, TuiStartError>
    >;
  }

  async resumeSession(
    input: TuiAgentStartInput
  ): Promise<Result<{ outcome: TuiResumeOutcome }, TuiResumeError>> {
    input = this.normalizePlatformInput(input);
    return this.gitCredentialChannels.handIn(input.gitCredentials, () =>
      this.resumeSessionExclusive(input)
    );
  }

  private async resumeSessionExclusive(
    input: TuiAgentStartInput
  ): Promise<Result<{ outcome: TuiResumeOutcome }, TuiResumeError>> {
    return this.launchSessionExclusive(input, true) as Promise<
      Result<{ outcome: TuiResumeOutcome }, TuiResumeError>
    >;
  }

  private async launchSessionExclusive(
    input: TuiAgentStartInput,
    isResuming: boolean
  ): Promise<Result<{ outcome: TuiStartOutcome | TuiResumeOutcome }, TuiStartError>> {
    const provider = this.resolveProvider(input.providerId);
    if (!provider.success) return err(provider.error);

    const ticket = this.queueLaunch(input.conversationId);
    return this.runLaunch(input.conversationId, async () => {
      await this.settleEvictions(input.conversationId);
      if (this.dequeueLaunch(input.conversationId, ticket)) {
        return this.cancelledSpawn(input.conversationId);
      }
      const active = this.sessions.get(input.conversationId);
      if (active?.pty) return ok({ outcome: 'attached' });

      // Claim before the first await so an eviction from here on cancels this launch, and
      // record the input now so an idle sweep never judges a launch the user just asked for.
      const generation = this.claimGeneration(input.conversationId);
      this.lifecycle.recordInput(input.conversationId);
      const intent = isResuming && input.sessionId ? 'resume' : 'fresh';
      const config: TuiSessionConfig = {
        input,
        intent,
        ...(isResuming && !input.sessionId ? { resumeFallback: true } : {}),
      };
      this.configs.set(input.conversationId, config);
      await this.gitCredentialChannels.hold(input.conversationId, input.gitCredentials);
      if (!this.isCurrentGeneration(input.conversationId, generation)) {
        return this.cancelledSpawn(input.conversationId);
      }
      this.unexpectedRespawns.delete(input.conversationId);
      if (isResuming) {
        this.setResumeState(input.conversationId, {
          requested: true,
          outcome: input.sessionId ? 'pending' : 'fresh-fallback',
          reason: input.sessionId ? undefined : 'missing-provider-session-id',
        });
      }

      const result = await this.spawnInto(
        this.sessionFor(input.conversationId),
        config,
        generation
      );
      if (!result.success) {
        await this.abandonLaunch(input.conversationId, generation);
        return result;
      }
      // Only a started agent can have left a session behind.
      this.launchFolders.set(input.conversationId, {
        providerId: input.providerId,
        cwd: input.cwd,
      });

      return ok({
        outcome: isResuming ? (input.sessionId ? 'resumed' : 'fresh-fallback') : 'started',
      });
    });
  }

  async stopSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    this.cancelQueuedLaunches(conversationId);
    this.bumpGeneration(conversationId);
    const config = this.configs.get(conversationId);
    if (config) this.configs.set(conversationId, { ...config, intent: 'stopped' });
    this.unexpectedRespawns.delete(conversationId);
    // A starting tmux client is left to attach first: ended now, its launcher could still
    // create the session after the kill has looked for it.
    const launching = this.tmuxLaunches.has(conversationId);
    const killing = launching
      ? this.tmuxLaunchSettled(conversationId).then(() => {
          this.registry.dispose(conversationId);
          return this.killTmuxForConfig(config);
        })
      : this.killTmuxForConfig(config);
    killing.catch((error: unknown) => {
      this.deps.logger.warn('TuiAgentsRuntime: tmux kill failed', {
        conversationId,
        error: String(error),
      });
    });
    if (!launching) this.registry.dispose(conversationId);
    const active = this.sessions.get(conversationId);
    if (active) active.pty = null;
    this.markExited(conversationId, null);
    this.agentStates.resetToIdle(conversationId);
    // Release what this session owns before awaiting anything: a start queued behind the
    // stop may claim the key as soon as this yields.
    const cleanup = Promise.all([
      this.gitCredentialChannels.release(conversationId),
      this.cleanupPromptSpill(conversationId),
    ]);
    // A later launch waits for this teardown, so the tmux kill and cleanup cannot reach it.
    this.trackStopTeardown(
      conversationId,
      Promise.allSettled([killing, cleanup]).then(() => undefined)
    );
    // Suspend-but-retain: scrollback, config tombstone, and list entry survive;
    // the stopped config keeps the key sweep-inert (snapshot returns null).
    this.lifecycle.end(conversationId, 'user');
    await cleanup;
    return ok(undefined);
  }

  async deleteSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    this.cancelQueuedLaunches(conversationId);
    this.viewSizes.delete(conversationId);
    await this.evict(conversationId, { cause: 'user', intent: 'remove' });
    return ok(undefined);
  }

  async deactivateSession(
    conversationId: string,
    cause: string
  ): Promise<Result<void, TuiSessionControlError>> {
    // An idle sweep must not cancel a start the user just asked for; other deactivations
    // (workspace teardown) win over starts queued before them.
    if (cause !== 'idle') this.cancelQueuedLaunches(conversationId);
    const config = this.configs.get(conversationId);
    // A launch in flight is evicted even before it has replaced a stopped or missing config.
    const inactive = !config || config.intent === 'stopped';
    if (inactive && !this.launching.has(conversationId)) return ok(undefined);
    await this.evict(conversationId, { cause, intent: 'suspend' });
    return ok(undefined);
  }

  async killSession(conversationId: string): Promise<Result<void, TuiSessionControlError>> {
    this.cancelQueuedLaunches(conversationId);
    await this.evict(conversationId, { cause: 'user', intent: 'remove' });
    return ok(undefined);
  }

  sendInput(conversationId: string, data: string): Result<void, TuiInputError> {
    const active = this.sessions.get(conversationId);
    if (!active?.pty) return err({ type: 'not-found', conversationId });
    active.pty.write(data);
    this.lifecycle.recordInput(conversationId);
    this.agentStates.markInputSubmitted(
      conversationId,
      active.provider,
      data,
      active.startHooksActive
    );
    return ok(undefined);
  }

  resize(conversationId: string, cols: number, rows: number): Result<void, TuiInputError> {
    const active = this.sessions.get(conversationId);
    // Sizes come from a view of the conversation's output, or for its session.
    if (!active && !this.logs.get(conversationId)?.subscribers) {
      return err({ type: 'not-found', conversationId });
    }
    // Keep only a size a terminal can have; a spawn uses it as given.
    if (!isTerminalDimension(cols) || !isTerminalDimension(rows)) return ok(undefined);
    this.viewSizes.set(conversationId, { cols, rows });
    if (!active?.pty) return ok(undefined);
    active.pty.resize(cols, rows);
    this.updateSessionSize(conversationId, cols, rows);
    return ok(undefined);
  }

  outputLog(key: { conversationId: string }): LiveSource {
    return {
      snapshot: async () => this.outputFor(key.conversationId).source.snapshot(),
      subscribe: (cb) => {
        const log = this.outputFor(key.conversationId);
        log.subscribers++;
        this.lifecycle.attach(key.conversationId);
        const unsubscribe = log.source.subscribe(cb);
        let disposed = false;
        return () => {
          if (disposed) return;
          disposed = true;
          this.lifecycle.detach(key.conversationId);
          unsubscribe();
          log.subscribers--;
          if (
            !log.subscribers &&
            !this.sessions.has(key.conversationId) &&
            this.logs.get(key.conversationId) === log
          ) {
            this.logs.delete(key.conversationId);
          }
          this.forgetViewSizeIfUnheld(key.conversationId);
        };
      },
    };
  }

  reconcile(): Promise<void> {
    return this.lifecycle.reconcile();
  }

  async dispose(): Promise<void> {
    const conversationIds = new Set([
      ...this.sessions.keys(),
      ...this.launching,
      ...this.queuedLaunches.keys(),
    ]);
    for (const conversationId of conversationIds) {
      this.cancelQueuedLaunches(conversationId);
      this.bumpGeneration(conversationId);
    }
    this.lifecycle.dispose();
    this.registry.killAll();
    this.hookServer.stop();
    await Promise.all([...this.promptSpills.keys()].map((key) => this.cleanupPromptSpill(key)));
    this.sessions.clear();
    this.logs.clear();
    this.configs.clear();
    this.viewSizes.clear();
    this.launchFolders.clear();
    await this.lifecycle.drainIntents();
  }

  private async spawnInto(
    session: TuiAgentSession,
    config: TuiSessionConfig,
    generation: number
  ): Promise<Result<void, TuiStartError>> {
    const providerResult = this.resolveProvider(config.input.providerId);
    if (!providerResult.success) return err(providerResult.error);

    const provider = providerResult.data;
    const isResuming = config.intent === 'resume';
    const resumeState =
      isResuming ||
      this.currentResumeState(config.input.conversationId)?.outcome === 'fresh-fallback'
        ? (this.currentResumeState(config.input.conversationId) ?? {
            requested: true,
            outcome: 'pending' as const,
          })
        : null;
    const startedAt = this.clock.now();
    session.provider = provider;
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: config.input.sessionId,
      status: 'starting',
      cols: config.input.cols,
      rows: config.input.rows,
      resume: resumeState,
      startedAt,
    });

    try {
      return await this.launchPty(session, config, generation, {
        provider,
        isResuming,
        resumeState,
        startedAt,
      });
    } catch (error) {
      // Building the command, trusting the workspace, preparing hooks, a spawn spec, or a
      // rejected or cancelled registry create threw: fail the start like a spawn failure so
      // its spill and channel are released.
      if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
        return this.cancelledSpawn(config.input.conversationId);
      }
      const message = String(error);
      this.markSpawnFailed(config, resumeState, startedAt, message);
      return err({ type: 'spawn-failed', conversationId: config.input.conversationId, message });
    }
  }

  private async launchPty(
    session: TuiAgentSession,
    config: TuiSessionConfig,
    generation: number,
    {
      provider,
      isResuming,
      resumeState,
      startedAt,
    }: {
      provider: ResolvedTuiProvider;
      isResuming: boolean;
      resumeState: TuiSessionState['resume'];
      startedAt: number;
    }
  ): Promise<Result<void, TuiStartError>> {
    // Every failure is reported only while this launch is still current.
    const fail = (message: string) => {
      if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
        return this.cancelledSpawn(config.input.conversationId);
      }
      this.markSpawnFailed(config, resumeState, startedAt, message);
      return err({
        type: 'spawn-failed' as const,
        conversationId: config.input.conversationId,
        message,
      });
    };
    const refuse = () =>
      fail(
        'The first prompt could not be delivered exactly: it needs a file in a temp folder ' +
          'whose path has only letters, digits and simple punctuation, and none was available.'
      );
    const onWindows = (this.deps.platform ?? process.platform) === 'win32';
    const prompt = isResuming ? undefined : config.input.initialPrompt;
    // Off Windows only its length decides the prompt's form, so a long prompt goes to a file before
    // the launch is planned: planned with it inline, the launch may exceed the argument limit.
    let delivered = prompt;
    if (prompt && !onWindows) {
      const early = await this.promptForLine(
        config.input.conversationId,
        generation,
        prompt,
        false
      );
      if (early === undefined) return this.cancelledSpawn(config.input.conversationId);
      if (early === null) return refuse();
      delivered = early;
    }
    // On Windows the first plan only decides whether cmd.exe reads the line, so it carries a plain
    // stand-in for the prompt: the prompt itself may be one no command line can carry.
    const commandResult = await this.deps.agentHost.buildPromptCommand(config.input.providerId, {
      ...promptCommandContext(config.input, isResuming),
      initialPrompt: prompt && onWindows ? 'prompt' : delivered,
    });
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }
    if (!commandResult.success) return fail(JSON.stringify(commandResult.error));
    let command = commandResult.data;
    if (config.input.trustWorkspace === true) {
      await this.workspaceTrust.ensureTrusted({
        providerId: config.input.providerId,
        workspacePath: config.input.cwd,
      });
    }
    const { env: hookEnv, startHooksActive } = await this.prepareHookEnv(config.input, provider);
    session.startHooksActive = startHooksActive;
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }

    // Git-credential behavior is applied last through the blessed construction (spec:
    // github-git-settings §4) so a "none" scrub wins over provider and hook env.
    const platform = currentAgentEnvPlatform(this.deps.platform);
    const envFor = (built: AgentCommand) =>
      applyGitCredentialsToEnv(
        mergeAgentEnvLayers(
          platform,
          // `built.env` carries the host's LANG, so the fallback must follow it.
          withUtf8Locale(
            mergeAgentEnvLayers(
              platform,
              {
                TERM: 'xterm-256color',
                COLORTERM: 'truecolor',
                TERM_PROGRAM: 'emdash',
                ...XTERM_PTY_DEFAULT_ENV,
              },
              built.env
            ),
            this.deps.platform
          ),
          config.input.providerVars ?? {},
          hookEnv
        ),
        config.input.gitCredentials,
        platform
      );
    let spawnSpec = await this.spawnSpec(command, config.input, envFor(command));
    // cmd.exe reads the agent's arguments when the line runs in cmd.exe, and also when the agent
    // is a batch file, whichever shell starts it.
    const throughCmd = () =>
      passesThroughCmd(spawnSpec.invocation) ||
      (onWindows &&
        passesThroughCmd(
          planExecutableLaunch({
            platform: 'win32',
            command: command.command,
            args: [],
            cwd: config.input.cwd,
            env: spawnSpec.env,
            fileExists: this.deps.fileExists,
          }).invocation
        ));
    // On Windows whether cmd.exe reads the line decides what may go on it; the command is rebuilt
    // with what was decided, and the plan that is spawned is checked again below.
    if (prompt && onWindows) {
      if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
        return this.cancelledSpawn(config.input.conversationId);
      }
      const decided = await this.promptForLine(
        config.input.conversationId,
        generation,
        prompt,
        throughCmd()
      );
      if (decided === undefined) return this.cancelledSpawn(config.input.conversationId);
      if (decided === null) return refuse();
      const rebuilt = await this.deps.agentHost.buildPromptCommand(config.input.providerId, {
        ...promptCommandContext(config.input, isResuming),
        initialPrompt: decided,
      });
      if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
        return this.cancelledSpawn(config.input.conversationId);
      }
      if (!rebuilt.success) return fail(JSON.stringify(rebuilt.error));
      command = rebuilt.data;
      spawnSpec = await this.spawnSpec(command, config.input, envFor(command));
      delivered = decided;
    }
    // The plan that is spawned never puts a prompt that is not plain on a line cmd.exe reads.
    if (delivered !== undefined && throughCmd() && !fitsCmdLine(delivered)) return refuse();
    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      return this.cancelledSpawn(config.input.conversationId);
    }
    const spawnSize = this.viewSizes.get(config.input.conversationId) ?? config.input;
    const tmuxLaunch = config.input.tmux
      ? this.trackTmuxLaunch(config.input.conversationId)
      : undefined;
    const creating = this.registry.create(
      config.input.conversationId,
      {
        invocation: spawnSpec.invocation,
        cwd: config.input.cwd,
        env: spawnSpec.env,
        cols: spawnSize.cols,
        rows: spawnSize.rows,
      },
      {
        output: session.output,
        tmux: Boolean(config.input.tmux),
        onProcess: (process) => {
          tmuxLaunch?.spawned(process);
          // Reset only after spawn succeeds, before new output is observed.
          // Reattaching a surviving process never enters spawnInto.
          // An untouched log holds nothing a client must drop (#3498).
          if (
            this.isCurrentGeneration(config.input.conversationId, generation) &&
            !session.output.untouched
          ) {
            session.output.reseed();
          }
        },
        onData: () => {
          if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
          this.lifecycle.recordOutput(config.input.conversationId);
        },
        onExit: (info) => {
          if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
          if (session.pty === pty) session.pty = null;
          if (isResuming && this.clock.now() - startedAt <= RESUME_FALLBACK_WINDOW_MS) {
            this.setResumeState(config.input.conversationId, {
              requested: true,
              outcome: 'fresh-fallback',
              reason: 'resume-process-exited-early',
            });
            const nextConfig: TuiSessionConfig = {
              input: config.input,
              intent: 'fresh',
              resumeFallback: true,
            };
            this.configs.set(config.input.conversationId, nextConfig);
            void this.launchCurrentConfig(config.input.conversationId);
            return;
          }
          this.markExited(config.input.conversationId, info);
          this.agentStates.resetToIdle(config.input.conversationId);
          if (this.maybeRespawnAfterUnexpectedExit(session, config, generation, info)) {
            // The respawn will report sessionStarted again; the active intent
            // stays live so a crash mid-respawn still reconciles.
            this.reports.sessionEnded(config.input.conversationId);
          } else {
            void this.cleanupPromptSpill(config.input.conversationId);
            // A tmux client's exit (e.g. a detach) leaves the agent inside running with
            // its channel; stop, delete and eviction release it with the tmux session.
            if (!config.input.tmux) {
              void this.gitCredentialChannels.release(config.input.conversationId);
            }
            this.lifecycle.end(config.input.conversationId, 'process-exited');
          }
        },
        onStateChange: () => {
          if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
          this.syncSessionState({
            conversationId: config.input.conversationId,
            providerId: config.input.providerId,
            cwd: config.input.cwd,
            sessionId: this.currentProviderSessionId(
              config.input.conversationId,
              config.input.sessionId
            ),
            status: pty.exited ? 'exited' : 'running',
            pid: pty.getPid(),
            cols: config.input.cols,
            rows: config.input.rows,
            resume: isResuming ? { requested: true, outcome: 'resumed' } : resumeState,
            startedAt,
            exit: pty.exitStatus
              ? { exitCode: pty.exitStatus.exitCode, signal: pty.exitStatus.signal ?? undefined }
              : undefined,
          });
        },
      }
    );
    creating.catch(() => tmuxLaunch?.end());
    const pty: PtySession = await creating;

    if (!this.isCurrentGeneration(config.input.conversationId, generation)) {
      // What cancelled this launch ends the tmux session once the client has attached.
      await this.tmuxLaunchSettled(config.input.conversationId);
      // Dispose (not just kill) so the late PTY is unregistered and its exit and output
      // can never reach a session started after it was replaced.
      if (this.registry.get(config.input.conversationId) === pty) {
        this.registry.dispose(config.input.conversationId);
      } else {
        pty.dispose();
      }
      return this.cancelledSpawn(config.input.conversationId);
    }

    session.pty = pty;
    // A size the view sent while the PTY was spawning.
    const latestSize = this.viewSizes.get(config.input.conversationId) ?? spawnSize;
    if (latestSize.cols !== spawnSize.cols || latestSize.rows !== spawnSize.rows) {
      pty.resize(latestSize.cols, latestSize.rows);
    }
    // Lifecycle report (spec §7.4): a resume spawn is optimistically 'loaded' (the CLI owns
    // replay; early exit triggers the fresh-fallback respawn below, which reports
    // 'replaced-by-new'); a fresh-fallback respawn means history was not restored; a plain
    // fresh start is not a resume attempt at all. `started` also persists the active intent.
    this.lifecycle.started(config.input.conversationId, {
      conversationId: config.input.conversationId,
      // A resume attempt (re)asserts the handle it spawned with. A fresh spawn's
      // provider-native id is unknown until hook capture, but the caller may declare an
      // emdash-chosen resume handle up front (spec §3.1) — report it so the index holds
      // the handle the session will actually resume by.
      providerSessionId: isResuming
        ? (config.input.sessionId ?? null)
        : (config.input.chosenSessionId ?? null),
      resumeOutcome: isResuming ? 'loaded' : config.resumeFallback ? 'replaced-by-new' : null,
    });
    if (!isResuming) {
      this.agentStates.markInitialPromptSubmitted(
        config.input.conversationId,
        config.input.providerId,
        provider,
        config.input.initialPrompt,
        session.startHooksActive
      );
    }
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: this.currentProviderSessionId(config.input.conversationId, config.input.sessionId),
      status: 'running',
      pid: pty.getPid(),
      cols: latestSize.cols,
      rows: latestSize.rows,
      resume: isResuming ? { requested: true, outcome: 'resumed' } : resumeState,
      startedAt,
    });
    return ok(undefined);
  }
  private createRetainedSession(conversationId: string): TuiAgentSession {
    return {
      output: this.outputFor(conversationId).source,
      pty: null,
      provider: null,
      startHooksActive: false,
    };
  }

  /**
   * The prompt for the agent's command line: as given, or a pointer to a file holding it when it is
   * longer than a command line takes or, on a line cmd.exe reads, not plain. `null` when no such
   * file could be written, `undefined` when the launch was cancelled meanwhile.
   */
  private async promptForLine(
    conversationId: string,
    generation: number,
    prompt: string,
    throughCmd: boolean
  ): Promise<string | null | undefined> {
    // Reuse a file only for the same prompt and command-line requirements.
    const existing = this.promptSpills.get(conversationId);
    if (existing?.source === prompt && existing.throughCmd === throughCmd) return existing.prompt;
    await this.cleanupPromptSpill(conversationId);
    const spill = await (
      this.deps.spillPrompt ??
      ((text) =>
        (throughCmd ? spillPromptForCmd : spillLargePrompt)(text, {
          onError: (error, promptLength) =>
            this.deps.logger.warn('Failed to write the TUI prompt to a file', {
              conversationId,
              promptLength,
              error: String(error),
            }),
        }))
    )(prompt);
    if (spill.refused) return null;
    if (spill.spilled) {
      if (!this.isCurrentGeneration(conversationId, generation)) {
        // Evicted while spilling: the eviction could not see this file, so remove it here.
        await this.removePromptSpill(conversationId, spill);
        return undefined;
      }
      this.promptSpills.set(conversationId, { ...spill, source: prompt, throughCmd });
    }
    return spill.prompt;
  }

  private async cleanupPromptSpill(conversationId: string): Promise<void> {
    const spill = this.promptSpills.get(conversationId);
    if (!spill) return;
    this.promptSpills.delete(conversationId);
    await this.removePromptSpill(conversationId, spill);
  }

  private async removePromptSpill(conversationId: string, spill: PromptSpillResult): Promise<void> {
    const cleanup = Promise.resolve().then(() => spill.cleanup());
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, PROMPT_SPILL_CLEANUP_TIMEOUT_MS);
    });
    try {
      await Promise.race([cleanup, timeout]);
    } catch (error) {
      this.deps.logger.warn('Failed to remove TUI prompt file', {
        conversationId,
        error: String(error),
      });
      return;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (timedOut) {
      this.deps.logger.warn('Timed out removing TUI prompt file', {
        conversationId,
        timeoutMs: PROMPT_SPILL_CLEANUP_TIMEOUT_MS,
      });
      void cleanup.catch((error) => {
        this.deps.logger.warn('Failed to remove TUI prompt file', {
          conversationId,
          error: String(error),
        });
      });
    }
  }

  private sessionFor(conversationId: string): TuiAgentSession {
    let session = this.sessions.get(conversationId);
    if (!session) {
      session = this.createRetainedSession(conversationId);
      this.sessions.set(conversationId, session);
    }
    return session;
  }

  /**
   * Runs an eviction and records it until it has finished, so a launch for the key waits
   * for it: eviction runs asynchronous steps (tmux, prompt spill, credential channel) and
   * must not reach state a launch claimed after it started.
   */
  private evict(conversationId: string, opts: EvictOptions): Promise<void> {
    const pending = this.evictions.get(conversationId);
    if (pending) return pending;
    const run = this.lifecycle.evict(conversationId, opts).finally(() => {
      if (this.evictions.get(conversationId) === run) this.evictions.delete(conversationId);
      this.forgetViewSizeIfUnheld(conversationId);
    });
    this.evictions.set(conversationId, run);
    return run;
  }

  /** No session, view or queued or running launch holds the conversation: forget its size. */
  private forgetViewSizeIfUnheld(conversationId: string): void {
    if (
      this.sessions.has(conversationId) ||
      this.logs.get(conversationId)?.subscribers ||
      this.launching.has(conversationId) ||
      this.queuedLaunches.has(conversationId)
    ) {
      return;
    }
    this.viewSizes.delete(conversationId);
  }

  /** Runs a launch under the key's mutex; `launching` marks it from its claim to its end. */
  private runLaunch<T>(conversationId: string, launch: () => Promise<T>): Promise<T> {
    return this.launchMutex.runExclusive(conversationId, async () => {
      try {
        return await launch();
      } finally {
        this.launching.delete(conversationId);
        this.forgetViewSizeIfUnheld(conversationId);
      }
    });
  }

  /** Records a start or resume as it queues for the key's launch mutex. */
  private queueLaunch(conversationId: string): QueuedLaunch {
    const ticket: QueuedLaunch = { cancelled: false };
    let queued = this.queuedLaunches.get(conversationId);
    if (!queued) {
      queued = new Set();
      this.queuedLaunches.set(conversationId, queued);
    }
    queued.add(ticket);
    return ticket;
  }

  /** Takes a launch off the queue as it runs; returns whether it was cancelled while queued. */
  private dequeueLaunch(conversationId: string, ticket: QueuedLaunch): boolean {
    const queued = this.queuedLaunches.get(conversationId);
    queued?.delete(ticket);
    if (queued?.size === 0) this.queuedLaunches.delete(conversationId);
    return ticket.cancelled;
  }

  /** A delete, kill, stop or deactivation wins over starts issued before it. */
  private cancelQueuedLaunches(conversationId: string): void {
    const queued = this.queuedLaunches.get(conversationId);
    if (!queued) return;
    for (const ticket of queued) ticket.cancelled = true;
    this.queuedLaunches.delete(conversationId);
  }

  private trackStopTeardown(conversationId: string, teardown: Promise<void>): void {
    const previous = this.stopTeardowns.get(conversationId);
    const run: Promise<void> = Promise.all([previous, teardown.catch(() => undefined)]).then(() => {
      if (this.stopTeardowns.get(conversationId) === run) {
        this.stopTeardowns.delete(conversationId);
      }
    });
    this.stopTeardowns.set(conversationId, run);
  }

  /**
   * Tracks a tmux client from before its spawn until it attaches or exits: it prints nothing
   * until it attaches, and exits when its launcher fails. `end` is for a spawn that failed.
   */
  private trackTmuxLaunch(conversationId: string): {
    spawned: (process: PtyProcess) => void;
    end: () => void;
  } {
    let resolve = () => {};
    const launch = new Promise<void>((settle) => {
      resolve = settle;
    });
    this.tmuxLaunches.set(conversationId, launch);
    const end = () => {
      if (this.tmuxLaunches.get(conversationId) === launch) {
        this.tmuxLaunches.delete(conversationId);
      }
      resolve();
    };
    return {
      spawned: (process) => {
        process.onData(end);
        process.onExit(end);
      },
      end,
    };
  }

  /** Resolves once the key's tmux client has attached or exited, or the wait runs out. */
  private async tmuxLaunchSettled(conversationId: string): Promise<void> {
    const launch = this.tmuxLaunches.get(conversationId);
    if (!launch) return;
    const waiting = new AbortController();
    const timedOut = this.clock
      .sleep(TMUX_LAUNCH_TIMEOUT_MS, { signal: waiting.signal, unref: true })
      .then(
        () => true,
        () => false
      );
    const expired = await Promise.race([launch.then(() => false), timedOut]);
    waiting.abort();
    // Another waiter may have given up on the launch already, and reported it.
    if (!expired || this.tmuxLaunches.get(conversationId) !== launch) return;
    this.tmuxLaunches.delete(conversationId);
    this.deps.logger.warn('TuiAgentsRuntime: tmux client did not attach before its session ended', {
      conversationId,
    });
  }

  /**
   * Waits until no eviction or stop teardown of the key is running; the caller claims the key
   * right after, without awaiting in between.
   */
  private async settleEvictions(conversationId: string): Promise<void> {
    const pending = () =>
      this.evictions.get(conversationId) ?? this.stopTeardowns.get(conversationId);
    let current = pending();
    while (current) {
      await current;
      current = pending();
    }
  }

  /** Releases what a launch that did not start holds, unless an eviction or stop already did. */
  private async abandonLaunch(conversationId: string, generation: number): Promise<void> {
    if (!this.isCurrentGeneration(conversationId, generation)) return;
    await this.cleanupPromptSpill(conversationId);
    await this.gitCredentialChannels.release(conversationId);
  }

  /**
   * Claims the key for a launch. The process it replaces has exited (a live one would have
   * been attached to); dispose it now so its late output cannot reach the new launch.
   */
  private claimGeneration(conversationId: string): number {
    this.launching.add(conversationId);
    const generation = this.bumpGeneration(conversationId);
    if (this.registry.get(conversationId)) this.registry.dispose(conversationId);
    return generation;
  }

  private bumpGeneration(conversationId: string): number {
    const next = ++this.lastGeneration;
    this.generations.set(conversationId, next);
    return next;
  }

  private isCurrentGeneration(conversationId: string, generation: number): boolean {
    return this.generations.get(conversationId) === generation;
  }

  private cancelledSpawn<T = void>(conversationId: string): Result<T, TuiStartError> {
    return err({
      type: 'spawn-failed',
      conversationId,
      message: 'Launch was cancelled by a newer session operation',
    });
  }

  private markSpawnFailed(
    config: TuiSessionConfig,
    resume: TuiSessionState['resume'],
    startedAt: number,
    message: string
  ): void {
    this.syncSessionState({
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      cwd: config.input.cwd,
      sessionId: config.input.sessionId,
      status: 'exited',
      cols: config.input.cols,
      rows: config.input.rows,
      resume,
      startedAt,
      exit: { exitCode: null, signal: 'spawn-failed' },
    });
    this.deps.logger.warn('TuiAgentsRuntime: failed to spawn session', {
      conversationId: config.input.conversationId,
      providerId: config.input.providerId,
      message,
    });
  }

  private async launchCurrentConfig(conversationId: string): Promise<void> {
    await this.runLaunch(conversationId, async () => {
      await this.settleEvictions(conversationId);
      const session = this.sessions.get(conversationId);
      const config = this.configs.get(conversationId);
      if (!session || session.pty || !config || config.intent === 'stopped') return;

      const generation = this.claimGeneration(conversationId);
      const result = await this.spawnInto(session, config, generation);
      if (result.success) return;
      // Cancelled by an eviction or stop, which already ended the session and released
      // what it held; ending it again would report a second end and re-suspend its intent.
      if (!this.isCurrentGeneration(conversationId, generation)) return;

      await this.cleanupPromptSpill(conversationId);
      await this.gitCredentialChannels.release(conversationId);
      this.lifecycle.end(conversationId, 'spawn-failed');
      this.deps.logger.warn('TuiAgentsRuntime: respawn/fallback failed', {
        conversationId,
        error: result.error,
      });
    });
  }

  private outputFor(conversationId: string): RetainedOutput {
    let log = this.logs.get(conversationId);
    if (!log) {
      log = { source: new LiveLogSource(this.deps.log), subscribers: 0 };
      this.logs.set(conversationId, log);
    }
    return log;
  }

  private resolveProvider(providerId: string): Result<ResolvedTuiProvider, TuiStartError> {
    const provider = this.deps.agentHost.resolveTuiProvider(providerId);
    if (provider) return ok(provider);
    return this.deps.agentHost.get(providerId)
      ? err({ type: 'no-command', providerId })
      : err({ type: 'unknown-provider', providerId });
  }

  private async prepareHookEnv(
    input: TuiAgentStartInput,
    provider: ResolvedTuiProvider
  ): Promise<{ env: Record<string, string>; startHooksActive: boolean }> {
    const declaresStart =
      provider.hooks.kind !== 'none' && provider.hooks.supportedEvents.includes('start');
    if (provider.hooks.kind === 'none') return { env: {}, startHooksActive: false };

    const hooksAvailable = await this.hookInstaller.ensureHooksInstalled({
      providerId: input.providerId,
      workspacePath: input.cwd,
      env: input.providerVars,
    });
    if (!hooksAvailable) {
      this.deps.logger.warn(
        'TuiAgentsRuntime: hook installation unavailable; continuing with hook endpoint',
        {
          conversationId: input.conversationId,
          providerId: input.providerId,
        }
      );
    }

    let hook;
    try {
      hook = await this.hookServer.ensureStarted();
    } catch (error) {
      this.deps.logger.warn('TuiAgentsRuntime: hook server unavailable; spawning without hooks', {
        conversationId: input.conversationId,
        providerId: input.providerId,
        error: String(error),
      });
      return { env: {}, startHooksActive: false };
    }

    return {
      env: {
        EMDASH_HOOK_PORT: String(hook.port),
        EMDASH_PTY_ID: input.conversationId,
        EMDASH_HOOK_NONCE: hook.token,
        EMDASH_HOOK_TOKEN: hook.token,
      },
      // Suppress Enter→working only when start hooks were actually installed.
      startHooksActive: declaresStart && hooksAvailable,
    };
  }

  private syncSessionState(state: TuiSessionState): void {
    const activity = this.lifecycle.activity(state.conversationId);
    const config = this.configs.get(state.conversationId);
    const next: TuiSessionState = {
      ...state,
      ...(config?.input.tmux ? { tmux: true } : {}),
    };
    if (activity.lastInputAt !== null) {
      next.lastInputAt = activity.lastInputAt;
    }
    if (activity.lastOutputAt !== null) {
      next.lastOutputAt = activity.lastOutputAt;
    }
    produceCell(this.sessionsList.states.list, (draft) => {
      draft[state.conversationId] = next;
    });
  }

  private syncSessionActivity(conversationId: string, activity: ActivityFields): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      if (activity.lastInputAt !== null) current.lastInputAt = activity.lastInputAt;
      if (activity.lastOutputAt !== null) current.lastOutputAt = activity.lastOutputAt;
    });
  }

  private lifecycleSnapshot(
    conversationId: string,
    activity: ActivityFields
  ): SessionSnapshotJudgment | null {
    // A launch in flight is fresh activity (the user's, or a respawn's), never idle.
    if (this.launching.has(conversationId)) return null;
    const config = this.configs.get(conversationId);
    if (!config || config.intent === 'stopped') return null;
    const state = peek(this.sessionsList.states.list)[conversationId];
    const now = this.clock.now();
    const tmuxLastOutputAt = tmuxActivityForInput(this.tmuxActivity, config.input);
    const lastOutputAt = maxNullable(activity.lastOutputAt, tmuxLastOutputAt);
    // Interactive busy window, plus tmux-side liveness: recent output inside the
    // tmux session must keep the key alive exactly as long as the idle policy's
    // output window would.
    const busy =
      (lastOutputAt !== null && now - lastOutputAt < BUSY_OUTPUT_WINDOW_MS) ||
      (tmuxLastOutputAt !== undefined && now - tmuxLastOutputAt < this.tmuxKeepAliveMs);
    return { running: state?.status === 'running', busy };
  }

  private setResumeState(
    conversationId: string,
    resume: NonNullable<TuiSessionState['resume']>
  ): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (current) {
        current.resume = resume;
        return;
      }
      const config = this.configs.get(conversationId);
      if (!config) return;
      draft[conversationId] = {
        conversationId,
        providerId: config.input.providerId,
        cwd: config.input.cwd,
        sessionId: config.input.sessionId,
        status: 'exited',
        cols: config.input.cols,
        rows: config.input.rows,
        resume,
        startedAt: this.clock.now(),
      };
    });
  }

  private markExited(conversationId: string, info: PtyExitInfo | null): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      current.status = 'exited';
      current.exit = info
        ? { exitCode: info.exitCode, signal: info.signal ?? undefined }
        : undefined;
    });
  }

  private updateSessionSize(conversationId: string, cols: number, rows: number): void {
    produceCell(this.sessionsList.states.list, (draft) => {
      const current = draft[conversationId];
      if (!current) return;
      current.cols = cols;
      current.rows = rows;
    });
  }

  private currentProviderSessionId(conversationId: string, fallback: string | null): string | null {
    return peek(this.sessionsList.states.list)[conversationId]?.sessionId ?? fallback;
  }

  private currentResumeState(conversationId: string): TuiSessionState['resume'] {
    return peek(this.sessionsList.states.list)[conversationId]?.resume ?? null;
  }

  private async spawnSpec(
    command: AgentCommand,
    input: TuiAgentStartInput,
    env: Record<string, string>
  ): Promise<Pick<PtySpawnSpec, 'invocation' | 'env'>> {
    const platform = this.deps.platform ?? process.platform;
    const shellProfile = await resolveTerminalShell({
      intent: 'system',
      platform,
      env: await this.deps.env(),
    });
    let tmux: { name: string; identity?: string } | undefined;
    if (input.tmux) {
      const resolvedTmux = await resolveTmuxSession(this.deps.exec, {
        identity: input.tmux.identity,
        label: workspaceLabel(input.cwd),
      });
      tmux = {
        name: resolvedTmux.name,
        identity: resolvedTmux.writeIdentity ? input.tmux.identity : undefined,
      };
    }
    const resolved = resolveLocalPtySpawn({
      intent: {
        kind: 'run-command',
        cwd: input.cwd,
        command: { kind: 'argv', command: command.command, args: command.args },
        shellSetup: input.shellSetup,
        shellProfile,
        tmux,
      },
      platform,
      env,
      fileExists: this.deps.fileExists,
    });
    logLocalPtySpawnWarnings(
      'TuiAgentsRuntime',
      resolved.warnings,
      { conversationId: input.conversationId },
      this.deps.logger
    );
    return { invocation: resolved.invocation, env: resolved.env };
  }

  private maybeRespawnAfterUnexpectedExit(
    session: TuiAgentSession,
    config: TuiSessionConfig,
    generation: number,
    info: PtyExitInfo
  ): boolean {
    if (config.input.tmux || config.intent === 'stopped') return false;
    if (!this.isUnexpectedExit(info)) return false;
    const current = this.configs.get(config.input.conversationId);
    if (!current || current.intent === 'stopped') return false;

    const attempts = this.unexpectedRespawns.get(config.input.conversationId) ?? 0;
    if (attempts >= MAX_UNEXPECTED_RESPAWNS) return false;
    this.unexpectedRespawns.set(config.input.conversationId, attempts + 1);
    setTimeout(() => {
      if (!this.isCurrentGeneration(config.input.conversationId, generation)) return;
      const active = this.sessions.get(config.input.conversationId);
      const latest = this.configs.get(config.input.conversationId);
      if (!active || active !== session || active.pty || !latest || latest.intent === 'stopped') {
        return;
      }
      const sessionId = this.currentProviderSessionId(
        config.input.conversationId,
        latest.input.sessionId
      );
      // A fresh command may already have acted on the prompt. Drop it even when retrying
      // by resume, since an early exit can fall back to fresh. A resume alone never sent it.
      const { initialPrompt, ...input } = latest.input;
      const retried = { ...input, ...(config.intent === 'resume' ? { initialPrompt } : {}) };
      if (sessionId && this.resumeMayOpenSiblingSession(active.provider, latest.input, sessionId)) {
        // The latest session in the folder may be the sibling's: start a new one instead.
        this.setResumeState(config.input.conversationId, {
          requested: true,
          outcome: 'fresh-fallback',
          reason: 'sibling-session-in-folder',
        });
        this.configs.set(config.input.conversationId, {
          input: { ...retried, sessionId: null },
          intent: 'fresh',
          resumeFallback: true,
        });
      } else {
        this.configs.set(config.input.conversationId, {
          ...latest,
          input: { ...retried, ...(sessionId ? { sessionId } : {}) },
          intent: sessionId ? 'resume' : latest.intent,
        });
      }
      void this.launchCurrentConfig(config.input.conversationId);
    }, RESPAWN_DELAY_MS);
    return true;
  }

  /**
   * Whether resuming `sessionId` could open another conversation's session: the provider's resume
   * command does not name it (it reopens the latest session, as `--continue` does), and another
   * conversation of the provider started where that latest session is looked up.
   */
  private resumeMayOpenSiblingSession(
    provider: ResolvedTuiProvider | null,
    input: TuiAgentStartInput,
    sessionId: string
  ): boolean {
    if (!provider) return false;
    const hasSibling = [...this.launchFolders].some(
      ([conversationId, folder]) =>
        conversationId !== input.conversationId &&
        folder.providerId === input.providerId &&
        (LATEST_SESSION_SPANS_HOST.has(input.providerId) || folder.cwd === input.cwd)
    );
    if (!hasSibling) return false;
    try {
      const { args, env } = provider.buildCommand({
        ...promptCommandContext({ ...input, sessionId }, true),
        cli: input.providerId,
      });
      return ![...args, ...Object.values(env)].some((value) => value.includes(sessionId));
    } catch {
      // The respawn builds the same command and reports its failure.
      return false;
    }
  }

  private isUnexpectedExit(info: PtyExitInfo): boolean {
    return info.exitCode !== 0 || info.signal !== null;
  }

  private async killTmuxForConfig(config: TuiSessionConfig | undefined): Promise<void> {
    try {
      await this.killTmuxForConfigUnbounded(config);
    } catch (error) {
      // A hung tmux server: the kill did not complete, but whatever waits for it (a restart,
      // an eviction) must not wait forever. The session may still exist.
      if (!(error instanceof TmuxCommandTimeoutError)) throw error;
      this.deps.logger.warn('TuiAgentsRuntime: tmux did not respond; session kill abandoned', {
        conversationId: config?.input.conversationId,
        error: error.message,
      });
    }
  }

  private async killTmuxForConfigUnbounded(config: TuiSessionConfig | undefined): Promise<void> {
    if ((this.deps.platform ?? process.platform) === 'win32') return;
    let sessionName: string | undefined;
    if (config?.input.tmux) {
      const resolved = await resolveTmuxSession(this.deps.exec, {
        identity: config.input.tmux.identity,
        label: workspaceLabel(config.input.cwd),
      });
      sessionName = resolved.exists ? resolved.name : undefined;
    }
    if (!sessionName) return;
    await killTmuxSession(this.deps.exec, sessionName, (error) => {
      if (error instanceof TmuxCommandTimeoutError) throw error;
      this.deps.logger.debug('TuiAgentsRuntime: tmux session not found or already stopped', {
        sessionName,
        error: String(error),
      });
    });
  }

  private normalizePlatformInput(input: TuiAgentStartInput): TuiAgentStartInput {
    if ((this.deps.platform ?? process.platform) !== 'win32' || !input.tmux) return input;
    const { tmux: _tmux, ...normalized } = input;
    return normalized;
  }

  private normalizePersistedInput(input: PersistedTuiAgentStartInput): TuiAgentStartInput {
    const { tmuxSessionName, ...current } = input;
    if (current.tmux || !tmuxSessionName) return this.normalizePlatformInput(current);
    const identity = decodeLegacyTmuxSessionName(tmuxSessionName);
    return this.normalizePlatformInput(identity ? { ...current, tmux: { identity } } : current);
  }
}

function tmuxActivityForInput(
  activity: ReadonlyMap<string, number>,
  input: Pick<TuiAgentStartInput, 'cwd' | 'tmux'>
): number | undefined {
  if (!input.tmux) return undefined;
  const byIdentity = activity.get(tmuxIdentityActivityKey(input.tmux.identity));
  return (
    byIdentity ??
    activity.get(makeTmuxSessionName(input.tmux.identity, workspaceLabel(input.cwd))) ??
    activity.get(makeLegacyTmuxSessionName(input.tmux.identity))
  );
}

function maxNullable(a: number | null, b: number | null | undefined): number | null {
  if (a === null) return b ?? null;
  if (b === null || b === undefined) return a;
  return Math.max(a, b);
}

function promptCommandContext(input: TuiAgentStartInput, isResuming: boolean) {
  return {
    extraArgs: input.extraArgs,
    autoApprove: input.autoApprove ?? false,
    sessionId: input.conversationId,
    providerSessionId: input.sessionId ?? undefined,
    isResuming,
    model: input.model ?? '',
  };
}
