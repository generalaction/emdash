import { err, isDeepEqual, ok, type Result, type Serializable } from '@emdash/shared';
import {
  createConcurrencyLimiter,
  createScope,
  KeyedMutex,
  type Scope,
} from '@emdash/shared/concurrency';
import type { Logger } from '@emdash/shared/logger';
import { runWithTimeout, TimeoutError } from '@emdash/shared/scheduling';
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
  type PathCandidate,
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
  probeCommandPaths,
  probeHostElevation,
  resolveRealpath,
} from '#services/host-dependencies/api/runtime/probe';
import { DiscoverySweep, REFRESH_WAIT_MS, type ProbeExec } from './discovery-sweep';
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
  private readonly probeSlots = createConcurrencyLimiter(4);
  private sweep?: DiscoverySweep;
  private readonly installMutex = new KeyedMutex();
  private readonly selectionMutex = new KeyedMutex();
  private selections: Record<string, HostDependencySelection> | null = null;
  private disposed = false;
  private lastSuccessfulAptUpdateAt: number | null = null;

  constructor(private readonly deps: HostDependenciesRuntimeDeps) {
    this.definitions = new Map(deps.definitions.map((definition) => [definition.id, definition]));
    this.stateScope = createScope({ label: `host-dependencies:${deps.hostId}` });
    this.current = query<HostDependencySnapshot>({
      fetch: () => this.readSweep(),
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
    return this.probeSlots.run(this.stateScope.signal, async () =>
      selection
        ? resolveOverride(id, selection, this.deps.exec)
        : (await this.enumerate(definition)).resolved
    );
  }

  async setSelection(
    id: DependencyId,
    selection: HostDependencySelection,
    options: { mutationIds?: readonly string[] } = {}
  ): Promise<HostDependencyViewResult> {
    if (!this.definitions.has(id)) return err({ type: 'unknown-dependency', id });
    if (selection) {
      const validated = await this.resolveSelection(id, selection);
      if (!validated.success) return validated;
    }
    return this.selectionMutex.runExclusive('selections', async () => {
      const selections = await this.loadSelections();
      if (!selections.success) return err(selections.error);
      const next = { ...selections.data };
      if (selection === null) delete next[id];
      else next[id] = selection;
      const saved = await this.saveSelections(next);
      if (!saved.success) return err(saved.error);
      this.selections = next;
      return this.settleView(id, options.mutationIds);
    });
  }

  async refresh(
    id?: DependencyId,
    options: { mutationIds?: readonly string[] } = {}
  ): Promise<Result<HostDependencySnapshot, HostDependencyError>> {
    if (id && !this.definitions.has(id)) return err({ type: 'unknown-dependency', id });

    try {
      if (id && !this.sweep && peek(this.current) !== undefined) {
        try {
          const view = await runWithTimeout(
            (signal) => this.settleView(id, options.mutationIds, signal),
            { timeoutMs: REFRESH_WAIT_MS, signal: this.stateScope.signal }
          );
          if (!view.success) return view;
        } catch (error) {
          if (!(error instanceof TimeoutError)) throw error;
          const definition = this.definitions.get(id)!;
          this.settleDependency(id, this.pendingView(definition), options.mutationIds);
        }
      } else {
        return ok(await this.readSweep(options.mutationIds));
      }
      return ok(peek(this.current)!);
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
      if (view.data.error?.type === 'io') return err(view.data.error);
      return err({ type: 'not-detected-after-install', id, output });
    }
    return view;
  }

  private async readSweep(mutationIds?: readonly string[]): Promise<HostDependencySnapshot> {
    const sweep = this.sweep ?? new DiscoverySweep();
    if (!this.sweep) {
      this.sweep = sweep;
      void sweep
        .run({
          definitions: [...this.definitions.values()].sort(
            (a, b) => Number(b.category === 'agent') - Number(a.category === 'agent')
          ),
          exec: this.deps.exec,
          signal: this.stateScope.signal,
          logger: this.deps.logger,
          elevation: (exec, signal) => this.probeSlots.run(signal, () => probeHostElevation(exec)),
          probe: (def, exec, signal, retry) =>
            this.probeSlots.run(signal, () => this.probeView(def, exec, retry)),
          publish: () => this.current.settle(this.sweepSnapshot(sweep)),
        })
        .catch((error: unknown) => {
          if (!this.disposed) this.deps.logger?.warn('Host dependency sweep failed', { error });
        })
        .finally(() => {
          this.sweep = undefined;
        });
    }
    await sweep.ready;
    // Merge against the latest targeted writes and acknowledge this caller in the
    // same turn; never write a snapshot back across an await.
    const snapshot = this.sweep === sweep ? this.sweepSnapshot(sweep) : peek(this.current)!;
    this.current.settle(snapshot, { mutationIds });
    return peek(this.current)!;
  }

  private pendingView(definition: HostDependencyDefinition): HostDependencyView {
    const previous = peek(this.current)?.dependencies[definition.id];
    const selection = this.selections?.[definition.id] ?? null;
    if (previous?.status === 'available' && isDeepEqual(previous.selection, selection))
      return previous;
    return {
      hostId: this.deps.hostId,
      definition,
      installOptions: installOptionsForPlatform(definition),
      selection,
      candidates: [],
      resolved: null,
      status: 'error',
      checkedAt: Date.now(),
      error: { type: 'io', message: 'Installation check has not completed' },
    };
  }

  private sweepSnapshot(sweep?: DiscoverySweep): HostDependencySnapshot {
    const previous = peek(this.current);
    const dependencies: Record<string, HostDependencyView> = {};
    for (const def of this.definitions.values()) {
      const result = sweep?.views.get(def.id);
      dependencies[def.id] =
        (sweep?.superseded.has(def.id) && previous?.dependencies[def.id]) ||
        (result?.success ? result.data : this.pendingView(def));
    }
    return {
      hostId: this.deps.hostId,
      generation: (previous?.generation ?? 0) + 1,
      hostElevation:
        sweep?.elevation === undefined ? (previous?.hostElevation ?? null) : sweep.elevation,
      dependencies,
    };
  }

  private async settleView(
    id: DependencyId,
    mutationIds?: readonly string[],
    signal = this.stateScope.signal
  ): Promise<HostDependencyViewResult> {
    const definition = this.definitions.get(id);
    if (!definition) return err({ type: 'unknown-dependency', id });
    const exec: ProbeExec = {
      exec: (file, args, opts) => this.deps.exec.exec(file, args, { ...opts, signal }),
    };
    const view = await this.probeSlots.run(signal, () => this.probeView(definition, exec));
    if (!view.success) return view;
    if (!this.disposed && !signal.aborted) this.settleDependency(id, view.data, mutationIds);
    return view;
  }

  private settleDependency(
    id: string,
    view: HostDependencyView,
    mutationIds?: readonly string[]
  ): void {
    const previous = peek(this.current);
    const snapshot = previous ?? this.sweepSnapshot();
    this.current.settle(
      {
        ...snapshot,
        generation: (previous?.generation ?? 0) + 1,
        dependencies: { ...snapshot.dependencies, [id]: view },
      },
      { mutationIds }
    );
    this.sweep?.superseded.add(id);
    if (!previous) this.current.invalidate();
  }

  private async probeView(
    definition: HostDependencyDefinition,
    exec: ProbeExec,
    retry?: () => void
  ): Promise<HostDependencyViewResult> {
    const id = definition.id;
    const selections = await this.loadSelections();
    if (!selections.success) return err(selections.error);
    const { candidates, resolved: auto } = await this.enumerate(definition, exec);
    const selection = selections.data[id] ?? null;
    const resolved = selection ? await resolveOverride(id, selection, exec) : auto;
    if (selection && !resolved.success && resolved.error.type === 'io') retry?.();
    const previous = peek(this.current)?.dependencies[id];
    if (
      selection &&
      !resolved.success &&
      resolved.error.type === 'io' &&
      previous?.status === 'available' &&
      isDeepEqual(previous.selection, selection)
    ) {
      return ok({ ...previous, candidates });
    }
    const view: HostDependencyView = {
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
    return ok(view);
  }

  private async enumerate(definition: HostDependencyDefinition, exec: ProbeExec = this.deps.exec) {
    const candidates: PathCandidate[] = [];
    const seen = new Set<string>();
    let lookupError: string | undefined;
    for (const command of definition.binaryNames) {
      const result = await probeCommandPaths(command, exec);
      // Reuse only this binary's known paths on an inconclusive probe. A completed
      // miss must clear them, and a PATH failure must never resurrect an override.
      if (!result.success) lookupError = result.error;
      const paths = result.success
        ? result.data
        : (peek(this.current)?.dependencies[definition.id]?.candidates ?? [])
            .filter((candidate) => candidate.command === command)
            .map((candidate) => candidate.path);
      for (const path of paths) {
        const realpath = await resolveRealpath(path, exec);
        const identity = executablePathIdentityKey(realpath);
        if (seen.has(identity)) continue;
        seen.add(identity);
        candidates.push({
          command,
          path,
          realpath,
          isPathDefault: candidates.length === 0,
        });
      }
    }
    const resolved: HostDependencyResolveResult =
      !candidates.length && lookupError !== undefined
        ? err({ type: 'io', message: lookupError })
        : resolveAutoSelection(definition.id, candidates);
    return { candidates, resolved };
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
