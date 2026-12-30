import { createHash } from 'node:crypto';
import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import type { Scope } from '@emdash/shared/concurrency';
import type { PluginRegistry } from '@emdash/shared/plugins';
import { compose, deduplicate } from '@emdash/shared/requests';
import {
  buildAllowlistedAgentEnv,
  mergeAgentEnvLayers,
  type AgentEnvPlatform,
} from '#primitives/agent-env/api';
import type { EnvSource, IExecutionContext } from '#primitives/exec/api';
import type { HostDependencyResolver, Platform } from '#primitives/host-dependencies/api';
import type { McpServerRegistration } from '#primitives/mcp/api';
import type { PluginFs } from '#primitives/plugin-fs/api';
import type {
  AcpSpawnResult,
  IAcpBehavior,
} from '#services/agent-plugins/api/plugins/capabilities/acp';
import type {
  AgentAuthDescriptor,
  AgentAuthStatus,
  IAgentAuthBehavior,
} from '#services/agent-plugins/api/plugins/capabilities/auth';
import type {
  AgentCommand,
  CommandContext,
} from '#services/agent-plugins/api/plugins/capabilities/prompt';
import {
  createSpawnContextResolver,
  type SpawnContext,
  type SpawnContextError,
  type SpawnContextResolver,
} from '#services/agent-plugins/api/spawn-context';
import type { IMcpBehavior } from './capabilities/mcp';
import type { ConfigRootContext } from './helpers/config-root';
import { createLocalPluginFs } from './helpers/local-plugin-fs';
import type { CLIAgentPluginProvider } from './index';

export type ResolvedAcpProvider = {
  behavior: IAcpBehavior;
};

export type ResolvedAuthProvider = {
  name: string;
  auth: AgentAuthDescriptor;
  behavior?: IAgentAuthBehavior;
};

export type ResolvedTuiProvider = {
  name: string;
  prompt: CLIAgentPluginProvider['capabilities']['prompt'];
  hooks: CLIAgentPluginProvider['capabilities']['hooks'];
  buildCommand: NonNullable<CLIAgentPluginProvider['behavior']['prompt']>['buildCommand'];
  parseHookEvent?: NonNullable<CLIAgentPluginProvider['behavior']['hooks']>['parseHookEvent'];
  validateSessionId?: NonNullable<
    CLIAgentPluginProvider['behavior']['sessions']
  >['validateSessionId'];
};

export type AgentHostDeps = {
  scope: Scope;
  registry: PluginRegistry<CLIAgentPluginProvider>;
  exec: IExecutionContext;
  dependencies: HostDependencyResolver;
  fs: PluginFs;
  env: EnvSource;
  homeDir: string;
  platform?: Platform;
  /**
   * Extra environment variable names (host settings `agentEnvPassthrough`) that agent spawns
   * receive from `env`. Unset keeps the built-in allowlist only.
   */
  agentEnvPassthrough?: () => Promise<readonly string[]>;
};

export type AgentHostError =
  | SpawnContextError
  | { type: 'capability-unsupported'; providerId: string; capability: string }
  | { type: 'invalid-state'; message: string };

export type AgentHostLoginCommand = {
  command: string;
  args: string[];
  env: Record<string, string>;
};

export type AgentHostAcpSpawn = AcpSpawnResult & {
  env: Record<string, string>;
  cwd: string;
};

export class AgentPluginHost {
  readonly dependencies: HostDependencyResolver;

  private readonly scope: Scope;
  private readonly registry: PluginRegistry<CLIAgentPluginProvider>;
  private readonly platform: Platform;
  private readonly agentEnvPlatform: AgentEnvPlatform;
  private readonly spawnContext: SpawnContextResolver;
  private readonly checkAuthStatusOnce: (
    providerId: string,
    env: AgentEnv | undefined
  ) => Promise<Result<AgentAuthStatus, AgentHostError>>;

  constructor(private readonly deps: AgentHostDeps) {
    this.scope = deps.scope.child('agent-host');
    this.registry = deps.registry;
    this.platform = deps.platform ?? currentPlatform();
    this.agentEnvPlatform = this.platform === 'windows' ? 'windows' : 'posix';
    this.dependencies = deps.dependencies;
    this.scope.use(deps.exec);
    this.spawnContext = createSpawnContextResolver({
      resolveCli: (providerId) => this.resolveCli(providerId),
      hasProvider: (providerId) => this.registry.get(providerId) !== undefined,
      env: deps.env,
      homeDir: deps.homeDir,
      includeShellVar: true,
      platform: this.agentEnvPlatform,
      passthroughNames: deps.agentEnvPassthrough,
    });
    this.scope.add(() => this.invalidateSpawnContext());
    const checkAuthStatusOnce = compose(
      async (input: { providerId: string; env?: AgentEnv }, _context: { signal?: AbortSignal }) =>
        await this.checkAuthStatusUncached(input.providerId, input.env),
      [deduplicate({ key: (input) => `${input.providerId}:${agentEnvFingerprint(input.env)}` })]
    );
    this.checkAuthStatusOnce = (providerId, env) => checkAuthStatusOnce({ providerId, env }, {});
  }

  get fs(): PluginFs {
    return this.deps.fs;
  }

  get homeDir(): string {
    return this.deps.homeDir;
  }

  async configRootContext(env?: AgentEnv): Promise<ConfigRootContext> {
    const ambient = buildAllowlistedAgentEnv(await this.deps.env(), {
      homeDir: this.deps.homeDir,
      includeShellVar: true,
      platform: this.agentEnvPlatform,
    });
    return {
      env: this.withCallerEnv(ambient, env),
      homeDir: this.deps.homeDir,
      platform: this.platform,
    };
  }

  get(providerId: string): CLIAgentPluginProvider | undefined {
    return this.registry.get(providerId);
  }

  getAll(): CLIAgentPluginProvider[] {
    return this.registry.getAll();
  }

  resolveAcp(providerId: string): ResolvedAcpProvider | null {
    const plugin = this.registry.get(providerId);
    if (!plugin || plugin.capabilities.acp.kind !== 'supported' || !plugin.behavior.acp) {
      return null;
    }

    return { behavior: plugin.behavior.acp };
  }

  resolveAuthProvider(providerId: string): ResolvedAuthProvider | null {
    const plugin = this.registry.get(providerId);
    if (!plugin) return null;

    return {
      name: plugin.metadata.name,
      auth: plugin.capabilities.auth,
      behavior: plugin.behavior.auth,
    };
  }

  resolveTuiProvider(providerId: string): ResolvedTuiProvider | null {
    const plugin = this.registry.get(providerId);
    const prompt = plugin?.behavior.prompt;
    if (!plugin || !prompt) return null;

    return {
      name: plugin.metadata.name,
      prompt: plugin.capabilities.prompt,
      hooks: plugin.capabilities.hooks,
      buildCommand: prompt.buildCommand,
      parseHookEvent: plugin.behavior.hooks?.parseHookEvent,
      validateSessionId: plugin.behavior.sessions?.validateSessionId,
    };
  }

  resolveSpawnContext(providerId: string): Promise<Result<SpawnContext, SpawnContextError>> {
    return this.spawnContext.resolve(providerId);
  }

  invalidateSpawnContext(providerId?: string): void {
    this.spawnContext.invalidate(providerId);
  }

  dispose(): Promise<void> {
    return this.scope.dispose();
  }

  checkAuthStatus(providerId: string, env?: AgentEnv) {
    return this.checkAuthStatusOnce(providerId, env);
  }

  async buildLoginCommand(
    providerId: string,
    methodId: string,
    callerEnv?: AgentEnv
  ): Promise<Result<AgentHostLoginCommand, AgentHostError>> {
    const provider = this.resolveAuthProvider(providerId);
    if (!provider) return err({ type: 'unknown-provider', providerId });

    const spawnContext = await this.resolveSpawnContext(providerId);
    if (!spawnContext.success) return err(spawnContext.error);
    const env = this.withCallerEnv(spawnContext.data.agentEnv, callerEnv);

    if (provider.auth.kind === 'none') {
      if (methodId !== 'cli-login') {
        return err({
          type: 'invalid-state',
          message: `Auth method '${methodId}' was not found for provider '${providerId}'`,
        });
      }
      return ok({ command: spawnContext.data.cli, args: [], env });
    }

    const method = provider.auth.methods.find((candidate) => candidate.id === methodId);
    if (!method) {
      return err({
        type: 'invalid-state',
        message: `Auth method '${methodId}' was not found for provider '${providerId}'`,
      });
    }
    if (method.kind !== 'cli-login') {
      return err({
        type: 'invalid-state',
        message: `Auth method '${methodId}' is not a CLI login method`,
      });
    }

    const override = provider.behavior?.buildLoginCommand?.(
      { cli: spawnContext.data.cli },
      methodId
    );
    return ok({
      command: override?.command ?? spawnContext.data.cli,
      args: override?.args ?? method.args,
      env,
    });
  }

  async readMcpServers(
    providerId: string,
    env?: AgentEnv
  ): Promise<Result<McpServerRegistration[], AgentHostError>> {
    const behavior = this.resolveMcpBehavior(providerId);
    if (!behavior.success) return behavior;
    return ok(await behavior.data.readServers(await this.mcpFs(behavior.data, env)));
  }

  async writeMcpServers(
    providerId: string,
    servers: McpServerRegistration[],
    env?: AgentEnv
  ): Promise<Result<void, AgentHostError>> {
    const behavior = this.resolveMcpBehavior(providerId);
    if (!behavior.success) return behavior;
    await behavior.data.writeServers(await this.mcpFs(behavior.data, env), servers);
    return ok();
  }

  async removeMcpServer(
    providerId: string,
    name: string,
    env?: AgentEnv
  ): Promise<Result<void, AgentHostError>> {
    const behavior = this.resolveMcpBehavior(providerId);
    if (!behavior.success) return behavior;
    await behavior.data.removeServer(await this.mcpFs(behavior.data, env), name);
    return ok();
  }

  async mcpConfigRoot(providerId: string, env?: AgentEnv): Promise<Result<string, AgentHostError>> {
    const behavior = this.resolveMcpBehavior(providerId);
    if (!behavior.success) return behavior;
    return ok(await this.resolveMcpRoot(behavior.data, env));
  }

  async buildPromptCommand(
    providerId: string,
    ctx: Omit<CommandContext, 'cli'>
  ): Promise<Result<AgentCommand, AgentHostError>> {
    const provider = this.resolveTuiProvider(providerId);
    if (!provider) return err({ type: 'capability-unsupported', providerId, capability: 'prompt' });
    const spawnContext = await this.resolveSpawnContext(providerId);
    if (!spawnContext.success) return err(spawnContext.error);
    const command = provider.buildCommand({ ...ctx, cli: spawnContext.data.cli });
    return ok({
      ...command,
      env: mergeAgentEnvLayers(this.agentEnvPlatform, spawnContext.data.agentEnv, command.env),
    });
  }

  async buildAcpSpawn(
    providerId: string,
    ctx: { cwd: string; env?: Record<string, string> }
  ): Promise<Result<AgentHostAcpSpawn, AgentHostError>> {
    const provider = this.resolveAcp(providerId);
    if (!provider) return err({ type: 'capability-unsupported', providerId, capability: 'acp' });
    const spawnContext = await this.resolveSpawnContext(providerId);
    if (!spawnContext.success) return err(spawnContext.error);
    const spawn = provider.behavior.buildSpawn({
      cwd: ctx.cwd,
      env: spawnContext.data.agentEnv,
      cli: spawnContext.data.cli,
    });
    return ok({
      ...spawn,
      // User-configured provider env (from Settings) wins over the allowlisted
      // agent env and any plugin defaults, mirroring the PTY path's providerVars.
      env: mergeAgentEnvLayers(
        this.agentEnvPlatform,
        spawnContext.data.agentEnv,
        spawn.env ?? {},
        ctx.env ?? {}
      ),
      cwd: ctx.cwd,
    });
  }

  private async resolveCli(providerId: string): Promise<string> {
    if (!this.registry.get(providerId)) {
      throw new Error(`Provider '${providerId}' was not found`);
    }

    const resolved = await this.dependencies.resolve(providerId);
    if (resolved.success) return resolved.data.path;
    throw new Error(`Provider '${providerId}' CLI could not be resolved: ${resolved.error.type}`);
  }

  private async checkAuthStatusUncached(
    providerId: string,
    callerEnv: AgentEnv | undefined
  ): Promise<Result<AgentAuthStatus, AgentHostError>> {
    const provider = this.resolveAuthProvider(providerId);
    if (!provider) return err({ type: 'unknown-provider', providerId });
    if (!provider.behavior || provider.auth.kind === 'none') return ok({ kind: 'unknown' });

    const spawnContext = await this.resolveSpawnContext(providerId);
    if (!spawnContext.success) return err(spawnContext.error);
    const agentEnv = this.withCallerEnv(spawnContext.data.agentEnv, callerEnv);

    return ok(
      await provider.behavior.checkStatus({
        cli: spawnContext.data.cli,
        exec: (command, args, opts) =>
          this.deps.exec.exec(command, args, { ...opts, env: { ...agentEnv } }),
        fs: this.fs,
        env: { ...agentEnv },
      })
    );
  }

  private withCallerEnv(base: Record<string, string>, env: AgentEnv | undefined) {
    return mergeAgentEnvLayers(this.agentEnvPlatform, base, env ?? {});
  }

  private async resolveMcpRoot(behavior: IMcpBehavior, env: AgentEnv | undefined) {
    const resolve = behavior.resolveConfigRoot;
    return resolve ? resolve(await this.configRootContext(env)) : this.homeDir;
  }

  private async mcpFs(behavior: IMcpBehavior, env: AgentEnv | undefined): Promise<PluginFs> {
    const root = await this.resolveMcpRoot(behavior, env);
    const paths = this.platform === 'windows' ? path.win32 : path.posix;
    // The home root keeps the injected fs; only an overridden root opens a local fs there.
    return paths.relative(this.homeDir, root) === ''
      ? this.fs
      : createLocalPluginFs(root, { followLinks: true });
  }

  private resolveMcpBehavior(
    providerId: string
  ): Result<NonNullable<CLIAgentPluginProvider['behavior']['mcp']>, AgentHostError> {
    const provider = this.registry.get(providerId);
    if (!provider) return err({ type: 'unknown-provider', providerId });
    if (provider.capabilities.mcp.kind !== 'supported' || !provider.behavior.mcp) {
      return err({ type: 'capability-unsupported', providerId, capability: 'mcp' });
    }
    return ok(provider.behavior.mcp);
  }
}

export type AgentEnv = Record<string, string>;

/** SHA-256 of an env, for in-memory cache keys: never put env values in keys or logs. */
export function agentEnvFingerprint(env: AgentEnv | undefined): string {
  const entries = Object.entries(env ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return 'none';
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function currentPlatform(): Platform {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}
