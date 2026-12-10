import { err, isDeepEqual, ok, type Result, type Serializable } from '@emdash/shared';
import { createConcurrencyLimiter, createScope, type Scope } from '@emdash/shared/concurrency';
import { KeyedMutex } from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import { waitWithSignal } from '@emdash/shared/scheduling';
import { type LeasedLiveModelProvider } from '@emdash/wire/rpc';
import { expose, peek, query, revisionOf, type Query } from '@emdash/wire/state';
import { z } from 'zod';
import type { IExecutionContext } from '#primitives/exec/api';
import {
  hostDependencySelectionSchema,
  type DependencyId,
  type HostDependencyDefinition,
  type HostDependencyError,
  type HostDependencyResolveResult,
  type HostDependencySelection,
  type HostDependencySnapshot,
  type HostDependencyView,
  type HostDependencyViewResult,
  type InstallMethod,
  type InstallOverride,
  type PathCandidate,
  type ResolvedHostDependency,
} from '#primitives/host-dependencies/api';
import type { KeyValueStore } from '#primitives/kv/api';
import { nativePathIdentityKey } from '#primitives/path/api';
import {
  hostDependenciesContract,
  type HostDependencyInstallBatchResult,
  type HostDependencyInstallRequest,
  type HostDependencyOperationProgress,
} from '#services/host-dependencies/api';
import {
  APT_UPDATE_COMMAND,
  aptInstallPackagesCommand,
} from '#services/host-dependencies/api/apt-commands';
import {
  probeHostElevation,
  probeCommandPaths,
  resolveRealpath,
} from '#services/host-dependencies/api/runtime/probe';
import {
  aptBatchElevation,
  aptBatchPackages,
  planInstallBatch,
  type ResolvedBatchRequest,
} from './install-batch';
import {
  buildInstallCommandInvocation,
  installExecutionError,
  installOptionsForPlatform,
  permissionDeniedError,
  resolveElevationDecision,
  resolveInstallerTool,
  resolveAutoSelection,
  selectInstallOption,
  type CommandExecutionResult,
  type InstallCommandKind,
  type PreparedInstallCommand,
} from './install-execution';
import { resolveOverride } from './resolve-override';

const STORE_KEY_PREFIX = 'host-dependencies';
const OUTPUT_TAIL_LIMIT = 20_000;
const APT_UPDATE_TTL_MS = 10 * 60 * 1000;
/** Safety-net re-probe cadence while the snapshot is observed (no PATH change detector exists). */
const SNAPSHOT_REVALIDATE_MS = 60_000;
// Wire can queue one refresh behind an active fetch. Two sweeps must fit its 30s deadline.
const SWEEP_TIMEOUT_MS = 12_000;
type SweepProbe = {
  exec: Pick<IExecutionContext, 'exec'>;
  signal: AbortSignal;
  failed: (command: string, durationMs: number) => void;
};

type InstallJobContext = {
  signal: AbortSignal;
  progress: (progress: HostDependencyOperationProgress) => void;
};

type SelectionDocument = {
  version: 1;
  selections: Record<string, HostDependencySelection>;
};

const selectionDocumentSchema = z.object({
  version: z.literal(1),
  selections: z.record(z.string(), hostDependencySelectionSchema),
});

type HostDependenciesLiveHost = LeasedLiveModelProvider<typeof hostDependenciesContract.snapshot>;

export type HostDependenciesRuntimeDeps = {
  hostId: string;
  definitions: HostDependencyDefinition[];
  store: KeyValueStore;
  exec: IExecutionContext;
  logger?: Logger;
};

export class HostDependenciesRuntime {
  private readonly definitions: Map<string, HostDependencyDefinition>;
  private readonly host: HostDependenciesLiveHost;
  private readonly current: Query<HostDependencySnapshot>;
  private readonly stateScope: Scope;
  private readonly installMutex = new KeyedMutex();
  private readonly selectionMutex = new KeyedMutex();
  private readonly sweepSlots = createConcurrencyLimiter(4);
  // Keep raw PATH answers by name: multiple aliases can project to one candidate.
  private readonly pathAnswers = new Map<
    string,
    { order: number; paths: Pick<PathCandidate, 'path' | 'realpath'>[] }
  >();
  private enumerationOrder = 0;
  // Query.settle cannot write through until the first full snapshot exists.
  private readonly coldViews = new Map<string, HostDependencyView>();
  private selections: Record<string, HostDependencySelection> | null = null;
  private disposed = false;
  private lastSuccessfulAptUpdateAt: number | null = null;

  constructor(private readonly deps: HostDependenciesRuntimeDeps) {
    this.definitions = new Map(deps.definitions.map((definition) => [definition.id, definition]));
    this.stateScope = createScope({ label: `host-dependencies:${deps.hostId}` });
    this.current = query<HostDependencySnapshot>({
      fetch: () => this.computeSnapshot(),
      equals: snapshotEquals,
      revalidateEveryMs: SNAPSHOT_REVALIDATE_MS,
      name: `host-dependencies:${deps.hostId}`,
      onError: (error) => deps.logger?.warn('Host dependency snapshot probe failed', { error }),
      onObservedChange: (observed) => {
        if (!observed && !this.disposed) this.current.invalidate();
      },
      scope: this.stateScope,
    });
    this.host = expose(
      hostDependenciesContract.snapshot,
      { current: this.current },
      {
        mutations: {
          setSelection: async (context) => {
            const result = await this.setSelection(context.input.id, context.input.selection, {
              mutationIds: [context.mutationId],
            });
            if (result.success) await context.observed('current', revisionOf(this.current));
            return result;
          },
          refresh: async (context) => {
            const refreshed = await this.refresh(context.input?.id, {
              mutationIds: [context.mutationId],
            });
            if (refreshed.success) await context.observed('current', revisionOf(this.current));
            return refreshed;
          },
        },
      }
    );
  }

  dispose(): void {
    this.disposed = true;
    void this.host.dispose();
    void this.stateScope.dispose();
  }

  liveHost(): HostDependenciesLiveHost {
    return this.host;
  }

  async resolve(
    id: DependencyId,
    selection?: HostDependencySelection
  ): Promise<HostDependencyResolveResult> {
    if (selection !== undefined) return this.resolveSelection(id, selection);
    const view = await this.settleView(id);
    if (!view.success) return view;
    if (!view.data.resolved) return err(view.data.error ?? { type: 'missing', id });
    return ok(view.data.resolved);
  }

  private async resolveSelection(
    id: DependencyId,
    selection: HostDependencySelection
  ): Promise<HostDependencyResolveResult> {
    const definition = this.definitions.get(id);
    if (!definition) return err({ type: 'unknown-dependency', id });
    if (selection) return this.checkOverride(id, selection);
    return resolveAutoSelection(id, await this.enumerate(definition));
  }

  async setSelection(
    id: DependencyId,
    selection: HostDependencySelection,
    options: { mutationIds?: readonly string[] } = {}
  ): Promise<HostDependencyViewResult> {
    if (!this.definitions.has(id)) return err({ type: 'unknown-dependency', id });
    const validated = selection ? await this.resolveSelection(id, selection) : null;
    if (validated && !validated.success) return validated;
    return this.selectionMutex.runExclusive('selections', async () => {
      const selections = await this.loadSelections();
      if (!selections.success) return err(selections.error);
      const next = { ...selections.data };
      if (selection === null) delete next[id];
      else next[id] = selection;
      const saved = await this.saveSelections(next);
      if (!saved.success) return err(saved.error);
      this.selections = next;
      return this.settleView(id, options.mutationIds, validated?.data);
    });
  }

  async refresh(
    id?: DependencyId,
    options: { mutationIds?: readonly string[] } = {}
  ): Promise<Result<HostDependencySnapshot, HostDependencyError>> {
    if (id && !this.definitions.has(id)) return err({ type: 'unknown-dependency', id });

    if (id && peek(this.current) !== undefined) {
      const view = await this.settleView(id, options.mutationIds);
      if (!view.success) return view;
      const settled = peek(this.current);
      if (settled) return ok(settled);
    }

    try {
      await this.current.refresh({ mutationIds: options.mutationIds });
      const snapshot = peek(this.current);
      if (!snapshot)
        return err({ type: 'io', message: 'Dependency snapshot refresh did not settle' });
      return ok(snapshot);
    } catch (error) {
      return err({
        type: 'io',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async runSelfUpdateCommand(
    id: DependencyId,
    ctx: InstallJobContext
  ): Promise<HostDependencyViewResult> {
    const definition = this.definitions.get(id);
    if (!definition) return err({ type: 'unknown-dependency', id });
    if (!definition.updateCommand) return err({ type: 'no-update-command', id });
    ctx.progress({ phase: 'resolving' });
    const resolved = await this.resolve(id);
    if (!resolved.success) return err(resolved.error);
    const output = captureTail();
    try {
      ctx.progress({ phase: 'running' });
      await this.deps.exec.execStreaming(
        resolved.data.path,
        definition.updateCommand.args,
        output.onChunk,
        { signal: ctx.signal }
      );
      ctx.progress({ phase: 'refreshing' });
      return this.settleView(id);
    } catch (error) {
      return err({
        type: 'command-failed',
        message: error instanceof Error ? error.message : String(error),
        output: output.read(),
      });
    }
  }

  async runInstallCommand(
    id: DependencyId,
    method: InstallMethod | undefined,
    ctx: InstallJobContext,
    options: { elevate?: boolean; commandKind?: InstallCommandKind } = {}
  ): Promise<HostDependencyViewResult> {
    ctx.progress({ phase: 'resolving' });
    const prepared = await this.prepareInstallCommand(id, method, options);
    if (!prepared.success) return prepared;

    const output = captureTail();
    ctx.progress({ phase: 'running' });
    const execution = await this.installMutex.runExclusive(prepared.data.option.method, () =>
      this.executePreparedInstall(prepared.data, ctx.signal, output.onChunk)
    );
    if (!execution.success) {
      return err(installExecutionError(prepared.data, execution, output.read(), this.deps.logger));
    }

    return this.refreshInstalledDependency(id, ctx, output.read());
  }

  async runInstallBatch(
    requests: HostDependencyInstallRequest[],
    ctx: InstallJobContext
  ): Promise<Result<HostDependencyInstallBatchResult, HostDependencyError>> {
    ctx.progress({ phase: 'resolving' });
    const plan = planInstallBatch(requests, (id) => this.definitions.get(id));
    const results: HostDependencyInstallBatchResult = { ...plan.errors };
    if (plan.aptBatch.length > 0) await this.runAptBatchGroup(plan.aptBatch, ctx, results);
    for (const { request } of plan.sequential) {
      results[request.id] = await this.runInstallCommand(request.id, request.method, ctx, {
        elevate: request.elevate,
      });
    }
    return ok(results);
  }

  private async prepareInstallCommand(
    id: DependencyId,
    method: InstallMethod | undefined,
    options: { elevate?: boolean; commandKind?: InstallCommandKind } = {}
  ): Promise<Result<PreparedInstallCommand, HostDependencyError>> {
    const definition = this.definitions.get(id);
    if (!definition) return err({ type: 'unknown-dependency', id });
    const option = selectInstallOption(installOptionsForPlatform(definition), method);
    if (!option) return err({ type: 'no-install-command', id });
    const commandKind = options.commandKind ?? 'install';
    const command =
      commandKind === 'update' ? (option.updateCommand ?? option.command) : option.command;
    const elevation = option.elevation ?? 'never';
    const elevationDecision = await resolveElevationDecision(
      elevation,
      options.elevate === true,
      this.deps.exec
    );
    if (!elevationDecision.success) {
      return err(
        permissionDeniedError({
          id,
          command,
          commandKind,
          message: elevationDecision.message,
          hostElevation: elevationDecision.hostElevation,
        })
      );
    }
    const installerProbe = await resolveInstallerTool(option.method, this.deps.exec);
    if (installerProbe && !installerProbe.found) {
      return err({
        type: 'installer-missing',
        id,
        tool: installerProbe.label,
        method: option.method,
      });
    }
    return ok({
      id,
      option,
      command,
      commandKind,
      elevation,
      elevated: elevationDecision.elevated,
      hostElevation: elevationDecision.hostElevation,
    });
  }

  private async executePreparedInstall(
    prepared: PreparedInstallCommand,
    signal: AbortSignal,
    onChunk: (chunk: string) => boolean
  ): Promise<CommandExecutionResult> {
    if (
      prepared.option.method === 'apt' &&
      prepared.commandKind === 'install' &&
      prepared.option.packages?.length
    ) {
      return this.executeAptPackageInstall(
        prepared.option.packages,
        prepared.elevated,
        signal,
        onChunk
      );
    }
    return this.executeShellCommand(prepared.command, prepared.elevated, signal, onChunk);
  }

  private async executeAptPackageInstall(
    packages: string[],
    elevated: boolean,
    signal: AbortSignal,
    onChunk: (chunk: string) => boolean
  ): Promise<CommandExecutionResult> {
    if (!this.hasFreshAptUpdate()) {
      const update = await this.executeShellCommand(APT_UPDATE_COMMAND, elevated, signal, onChunk);
      if (!update.success) return update;
      this.lastSuccessfulAptUpdateAt = Date.now();
    }
    return this.executeShellCommand(aptInstallPackagesCommand(packages), elevated, signal, onChunk);
  }

  private async executeShellCommand(
    command: string,
    elevated: boolean,
    signal: AbortSignal,
    onChunk: (chunk: string) => boolean
  ): Promise<CommandExecutionResult> {
    try {
      const shell = buildInstallCommandInvocation(command, elevated ? 'sudo' : 'plain');
      const result = await this.deps.exec.execStreaming(shell.command, shell.args, onChunk, {
        signal,
      });
      return result.exitCode === 0
        ? { success: true }
        : { success: false, exitCode: result.exitCode };
    } catch (error) {
      return {
        success: false,
        exitCode: null,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async runAptBatchGroup(
    requests: ResolvedBatchRequest[],
    ctx: InstallJobContext,
    results: HostDependencyInstallBatchResult
  ): Promise<void> {
    const { policy, elevate } = aptBatchElevation(requests);
    const decision = await resolveElevationDecision(policy, elevate, this.deps.exec);
    if (!decision.success) {
      for (const { request, option } of requests) {
        results[request.id] = err(
          permissionDeniedError({
            id: request.id,
            command: option.command,
            commandKind: 'install',
            message: decision.message,
            hostElevation: decision.hostElevation,
          })
        );
      }
      return;
    }
    const installerProbe = await resolveInstallerTool('apt', this.deps.exec);
    if (installerProbe && !installerProbe.found) {
      for (const { request } of requests) {
        results[request.id] = err({
          type: 'installer-missing',
          id: request.id,
          tool: installerProbe.label,
          method: 'apt',
        });
      }
      return;
    }

    const output = captureTail();
    ctx.progress({ phase: 'running' });
    const packages = aptBatchPackages(requests);
    const execution = await this.installMutex.runExclusive('apt', () =>
      this.executeAptPackageInstall(packages, decision.elevated, ctx.signal, output.onChunk)
    );
    if (!execution.success) {
      for (const { request, option } of requests) {
        results[request.id] = err(
          installExecutionError(
            {
              id: request.id,
              command: option.command,
              commandKind: 'install',
              elevation: policy,
              elevated: decision.elevated,
              hostElevation: decision.hostElevation,
            },
            execution,
            output.read(),
            this.deps.logger
          )
        );
      }
      return;
    }

    ctx.progress({ phase: 'refreshing' });
    try {
      await this.deps.exec.refreshShellEnv?.();
    } catch (error) {
      const failure: HostDependencyViewResult = err({
        type: 'io',
        message: error instanceof Error ? error.message : String(error),
      });
      for (const { request } of requests) results[request.id] = failure;
      return;
    }
    for (const { request } of requests) {
      results[request.id] = await this.detectInstalledDependency(request.id, output.read());
    }
  }

  private hasFreshAptUpdate(): boolean {
    return (
      this.lastSuccessfulAptUpdateAt !== null &&
      Date.now() - this.lastSuccessfulAptUpdateAt < APT_UPDATE_TTL_MS
    );
  }

  private async refreshInstalledDependency(
    id: DependencyId,
    ctx: InstallJobContext,
    output: string
  ): Promise<HostDependencyViewResult> {
    ctx.progress({ phase: 'refreshing' });

    try {
      await this.deps.exec.refreshShellEnv?.();
      return await this.detectInstalledDependency(id, output);
    } catch (error) {
      return err({ type: 'io', message: error instanceof Error ? error.message : String(error) });
    }
  }

  private async detectInstalledDependency(
    id: DependencyId,
    output: string
  ): Promise<HostDependencyViewResult> {
    const view = await this.settleView(id);
    if (!view.success) return view;
    if (view.data.status !== 'available') {
      return err({ type: 'not-detected-after-install', id, output });
    }
    return view;
  }

  private async computeSnapshot(): Promise<HostDependencySnapshot> {
    const dependencies: Record<string, HostDependencyView> = {};
    const coldAtStart = new Map(this.coldViews);
    const deadline = new AbortController();
    const signal = AbortSignal.any([this.stateScope.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), SWEEP_TIMEOUT_MS);
    const commands: string[] = [];
    let longestMs = 0;
    const probe: SweepProbe = {
      exec: {
        exec: async (cmd, args, options) => {
          signal.throwIfAborted();
          return this.deps.exec.exec(cmd, args, { ...options, signal });
        },
      },
      signal,
      failed: (command, ms) => {
        commands.push(command);
        longestMs = Math.max(longestMs, ms);
      },
    };
    try {
      const selections = await waitWithSignal(this.loadSelections(), signal);
      const definitions = [...this.definitions.values()].sort(
        (a, b) => Number(b.category === 'agent') - Number(a.category === 'agent')
      );
      const [, hostElevation] = await Promise.all([
        selections.success &&
          Promise.all(
            definitions.map(async (definition) => {
              dependencies[definition.id] = await this.buildView(
                definition,
                selections.data[definition.id] ?? null,
                probe
              );
            })
          ),
        this.runProbe(probeHostElevation, probe),
      ]);
      for (const [id, view] of this.coldViews) {
        if (view !== coldAtStart.get(id)) dependencies[id] = view;
      }
      this.coldViews.clear();
      return {
        hostId: this.deps.hostId,
        generation: (peek(this.current)?.generation ?? 0) + 1,
        hostElevation: hostElevation ?? peek(this.current)?.hostElevation ?? null,
        dependencies,
      };
    } finally {
      clearTimeout(timer);
      if (commands.length && !this.disposed) {
        this.deps.logger?.warn('Host dependency lookups failed to run', {
          count: commands.length,
          commands,
          longestMs,
        });
      }
    }
  }

  private async runProbe<T>(
    work: (exec: Pick<IExecutionContext, 'exec'>) => Promise<T>,
    sweep?: SweepProbe
  ): Promise<T | undefined> {
    if (!sweep) return work(this.deps.exec);
    const { signal } = sweep;
    if (signal.aborted) return;
    try {
      // Stop waiting at the deadline, but hold the slot until the operation actually exits.
      return await waitWithSignal(
        this.sweepSlots.run(signal, () => work(sweep.exec)),
        signal
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  private async settleView(
    id: DependencyId,
    mutationIds?: readonly string[],
    validated?: ResolvedHostDependency
  ): Promise<HostDependencyViewResult> {
    const definition = this.definitions.get(id);
    if (!definition) return err({ type: 'unknown-dependency', id });
    const selections = await this.loadSelections();
    if (!selections.success) return err(selections.error);
    const view = await this.buildView(
      definition,
      selections.data[id] ?? null,
      undefined,
      validated
    );
    if (!this.disposed) {
      if (!peek(this.current)) this.coldViews.set(id, view);
      this.current.settle(
        (previous) => ({
          hostId: this.deps.hostId,
          generation: (previous?.generation ?? 0) + 1,
          hostElevation: previous?.hostElevation ?? null,
          dependencies: { ...previous?.dependencies, [id]: view },
        }),
        { mutationIds }
      );
    }
    return ok(view);
  }

  private async buildView(
    definition: HostDependencyDefinition,
    selection: HostDependencySelection,
    probe?: SweepProbe,
    validated?: ResolvedHostDependency
  ): Promise<HostDependencyView> {
    const id = definition.id;
    const candidates = await this.enumerate(definition, probe);
    const resolved = selection
      ? await this.checkOverride(id, selection, probe, validated)
      : resolveAutoSelection(id, candidates);
    return {
      hostId: this.deps.hostId,
      definition,
      installOptions: installOptionsForPlatform(definition),
      selection,
      candidates,
      resolved: resolved.success ? resolved.data : null,
      status: resolved.success
        ? 'available'
        : resolved.error.type === 'missing'
          ? 'missing'
          : 'error',
      checkedAt: Date.now(),
      ...(resolved.success ? {} : { error: resolved.error }),
    };
  }

  private async checkOverride(
    id: string,
    selection: InstallOverride,
    probe?: SweepProbe,
    validated?: ResolvedHostDependency
  ): Promise<HostDependencyResolveResult> {
    const command = selection.kind === 'cli' ? selection.command : selection.path;
    const start = Date.now();
    const result = await this.runProbe((exec) => resolveOverride(id, selection, exec), probe);
    let message = `Cannot verify "${command}".`;
    if (result) {
      if (result.success || result.error.type !== 'io') return result;
      message = result.error.message;
    }
    probe?.failed(command, Date.now() - start);
    if (validated && isDeepEqual(validated.source, selection)) return ok(validated);
    const previous = this.previousView(id);
    if (previous && isDeepEqual(previous.selection, selection)) {
      if (previous.resolved) return ok(previous.resolved);
      if (previous.error) return err(previous.error);
    }
    return err({ type: 'invalid-selection', id, message });
  }

  private previousView(id: string) {
    return peek(this.current)?.dependencies[id] ?? this.coldViews.get(id);
  }

  private async enumerate(
    definition: HostDependencyDefinition,
    probe?: SweepProbe
  ): Promise<PathCandidate[]> {
    const order = ++this.enumerationOrder;
    const candidates: PathCandidate[] = [];
    const seen = new Set<string>();
    for (const command of definition.binaryNames) {
      const start = Date.now();
      let paths = await this.runProbe(async (exec) => {
        const lookup = await probeCommandPaths(command, exec);
        if (!lookup.success) return;
        const found = [];
        for (const path of lookup.data)
          found.push({ path, realpath: await resolveRealpath(path, exec) });
        return found;
      }, probe);
      const previous = this.pathAnswers.get(command);
      if (!paths) {
        probe?.failed(command, Date.now() - start);
        paths = previous?.paths ?? [];
      } else if (!previous || previous.order < order) {
        // A slow sweep must not overwrite a newer interactive lookup's answer.
        this.pathAnswers.set(command, { order, paths });
      }
      for (const { path, realpath } of paths) {
        const identity = executablePathIdentityKey(realpath);
        if (seen.has(identity)) continue;
        seen.add(identity);
        candidates.push({ command, path, realpath, isPathDefault: candidates.length === 0 });
      }
    }
    return candidates;
  }

  private async loadSelections(): Promise<
    Result<Record<string, HostDependencySelection>, HostDependencyError>
  > {
    if (this.selections) return ok(this.selections);
    const loaded = await this.deps.store.get(this.storeKey());
    if (!loaded.success) return err({ type: 'io', message: loaded.error.message });
    if (loaded.data === null) {
      this.selections = {};
      return ok(this.selections);
    }
    const parsed = selectionDocumentSchema.safeParse(loaded.data);
    if (!parsed.success) return err({ type: 'io', message: z.prettifyError(parsed.error) });
    this.selections = parsed.data.selections;
    return ok(this.selections);
  }

  private async saveSelections(
    selections: Record<string, HostDependencySelection>
  ): Promise<Result<void, HostDependencyError>> {
    const doc: SelectionDocument = { version: 1, selections };
    const saved = await this.deps.store.set(this.storeKey(), doc as unknown as Serializable);
    if (!saved.success) return err({ type: 'io', message: saved.error.message });
    return ok();
  }

  private storeKey(): string {
    return `${STORE_KEY_PREFIX}:${this.deps.hostId}:selections`;
  }
}

function executablePathIdentityKey(path: string): string {
  try {
    return nativePathIdentityKey(path);
  } catch {
    return `raw:${path}`;
  }
}

function snapshotEquals(left: HostDependencySnapshot, right: HostDependencySnapshot): boolean {
  if (!left || !right) return Object.is(left, right);
  return isDeepEqual(normalizeSnapshot(left), normalizeSnapshot(right));
}

function normalizeSnapshot(snapshot: HostDependencySnapshot) {
  return {
    hostId: snapshot.hostId,
    hostElevation: snapshot.hostElevation,
    dependencies: Object.fromEntries(
      Object.entries(snapshot.dependencies).map(([id, view]) => [id, { ...view, checkedAt: 0 }])
    ),
  };
}

function captureTail(limit = OUTPUT_TAIL_LIMIT) {
  let output = '';
  return {
    onChunk: (chunk: string) => {
      output = `${output}${chunk}`.slice(-limit);
      return true;
    },
    read: () => output,
  };
}
