import { createScope, type Scope } from '@emdash/shared/concurrency';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import type { ContractClient } from '@emdash/wire/rpc';
import { observe, remote, snapshot, type RemoteModel } from '@emdash/wire/state';
import { nativePathIdentityKey } from '#primitives/path/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- the registry sequences lifecycle scripts through the scripts runtime (activation-scripts-via-terminals spec); the contract has no services-level home yet
import { scriptsContract } from '#runtimes/scripts/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import type {
  ScriptKind,
  ScriptRuns,
  ScriptRunState,
  ScriptWorkspaceFacts,
} from '#runtimes/scripts/api';

export type ScriptsClient = ContractClient<typeof scriptsContract>;

export const DEFAULT_SCRIPT_TIMEOUT_MS = 5 * 60 * 1000;
const FAILURE_TAIL_EXCERPT_LENGTH = 600;

/**
 * The activation manager's runner seam. The scripts-plane runner below is the one
 * production implementation (spec: activation-scripts-via-terminals — one execution
 * plane); tests inject fakes.
 */
export type WorkspaceScriptRunInput = {
  id: string;
  command: string;
  shellSetup: string;
  env: Record<string, string>;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type WorkspaceScriptRunOutcome =
  | { status: 'succeeded'; outputTail: string }
  | {
      status: 'failed' | 'timed-out' | 'cancelled';
      message: string;
      exitCode?: number;
      outputTail: string;
    };

export type WorkspaceScriptRunner = {
  run(input: WorkspaceScriptRunInput): Promise<WorkspaceScriptRunOutcome>;
};

/** For registries constructed without a scripts client (tests): fail honestly. */
export function unavailableScriptRunner(): WorkspaceScriptRunner {
  return {
    async run(input) {
      return {
        status: 'failed',
        message: `Script "${input.id}" could not run: no scripts runtime is available`,
        outputTail: '',
      };
    },
  };
}

/** Folds the tail of a failed run's output into its human-facing message. */
export function failureMessageWithTail(message: string, outputTail: string): string {
  const tail = outputTail.trim();
  if (tail.length === 0) return message;
  const excerpt =
    tail.length > FAILURE_TAIL_EXCERPT_LENGTH
      ? `…${tail.slice(-FAILURE_TAIL_EXCERPT_LENGTH)}`
      : tail;
  return `${message}\n${excerpt}`;
}

/**
 * The activation manager's runner, backed by the scripts runtime (spec:
 * activation-scripts-via-terminals — one execution plane). Start + wait carry the
 * run; an abort maps onto the stop verb, so deactivation kills through the same
 * control everyone else uses. Facts are the registry's record facts — the env the
 * script sees is identical to a manual run's by construction.
 */
export function createScriptsPlaneRunner(options: {
  client: ScriptsClient;
  factsFor: (workspacePath: string) => Promise<ScriptWorkspaceFacts>;
  onSettled?: (workspacePath: string, run: ScriptRunState) => Promise<void>;
  logger?: Logger;
}): WorkspaceScriptRunner {
  const logger = options.logger ?? noopLogger;
  return {
    async run(input): Promise<WorkspaceScriptRunOutcome> {
      const script = input.id as ScriptKind;
      const key = { workspacePath: input.cwd, script };
      const stop = () => {
        void Promise.resolve(options.client.stop(key)).catch((error) => {
          logger.warn?.(`stopping script '${script}' failed`, { error });
        });
      };
      const facts = await options.factsFor(input.cwd);
      input.signal?.addEventListener('abort', stop, { once: true });
      try {
        const started = await options.client.start({
          ...key,
          command: input.command,
          shellSetup: input.shellSetup,
          env: input.env,
          provenance: 'activation',
          facts,
          timeoutMs: input.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS,
        });
        if (!started.success) {
          return {
            status: 'failed',
            message: started.error.message,
            outputTail: '',
          };
        }
        // Replaced by a newer run of the script before it spawned: report that, not a failure.
        if (started.data.status !== 'running') return toRunnerOutcome(script, started.data);
        // The abort may have landed between start and the listener firing.
        if (input.signal?.aborted) stop();
        const settled = await options.client.wait({ ...key, runId: started.data.runId });
        if (!settled.success) {
          return { status: 'failed', message: settled.error.message, outputTail: '' };
        }
        await options.onSettled?.(input.cwd, settled.data);
        return toRunnerOutcome(script, settled.data);
      } finally {
        input.signal?.removeEventListener('abort', stop);
      }
    },
  };
}

function toRunnerOutcome(script: ScriptKind, run: ScriptRunState): WorkspaceScriptRunOutcome {
  if (run.status === 'succeeded') return { status: 'succeeded', outputTail: run.outputTail };
  const status = run.status === 'running' ? 'failed' : run.status;
  const message = run.message ?? `Script "${script}" ${status}`;
  return {
    status,
    message: failureMessageWithTail(message, run.outputTail),
    ...(run.exitCode !== null && run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
    outputTail: run.outputTail,
  };
}

export type ObservedScriptRun = {
  workspacePath: string;
  script: ScriptKind;
  runId: string;
  status: ScriptRunState['status'];
  provenance: ScriptRunState['provenance'];
  message?: string;
  outputTail: string;
};

/**
 * The single step-writer's eye (spec: observation is the single step-writer): watches
 * the scripts runtime's per-workspace run state and surfaces every transition —
 * whoever started the run — so the registry mirrors activation, manual, and retry
 * runs into durable lifecycle steps with no special routing. A run vanishing from
 * the model without settling (scripts worker restart) surfaces as a synthetic
 * cancelled transition, so the timeline never shows a phantom in-flight run.
 */
export class ScriptRunsObserver {
  private readonly client: ScriptsClient;
  private readonly onRun: (run: ObservedScriptRun) => void | Promise<void>;
  private readonly logger: Logger;
  private readonly writes = new Map<string, Promise<void>>();
  private readonly scope: Scope;
  private readonly runs: RemoteModel<typeof scriptsContract.runs>;
  private readonly watched = new Map<string, Scope>();
  /** Last seen run per workspacePath\0script — the transition filter. */
  private readonly seen = new Map<
    string,
    { runId: string; provenance: ScriptRunState['provenance']; status: ScriptRunState['status'] }
  >();

  constructor(options: {
    client: ScriptsClient;
    onRun: (run: ObservedScriptRun) => void | Promise<void>;
    logger?: Logger;
  }) {
    this.client = options.client;
    this.onRun = options.onRun;
    this.logger = options.logger ?? noopLogger;
    this.scope = createScope({ label: 'workspace-registry:script-runs-observer' });
    this.runs = remote(scriptsContract.runs, this.client.runs, { scope: this.scope });
  }

  /** Reconciles the watched set of workspace paths; extra watchers are released. */
  sync(paths: ReadonlySet<string>): void {
    const desired = new Map<string, string>();
    for (const path of paths) desired.set(nativePathIdentityKey(path), path);

    for (const [identity, scope] of this.watched) {
      if (!desired.has(identity)) {
        this.watched.delete(identity);
        for (const key of this.writes.keys()) {
          if (key.startsWith(`${identity}\u0000`)) {
            this.seen.delete(key);
            this.writes.delete(key);
          }
        }
        void scope.dispose();
      }
    }
    for (const [identity, path] of desired) {
      if (this.watched.has(identity)) continue;
      const scope = createScope({ label: `script-runs:${path}` });
      this.watched.set(identity, scope);
      const model = this.runs({ workspacePath: path });
      observe(
        model.states.current,
        (snapshot) => {
          if (snapshot.status === 'loading') return;
          this.apply(path, identity, snapshot.value ?? {});
        },
        { scope, immediate: true }
      );
    }
  }

  /** Observe retained runs before the next activation establishes its script baseline. */
  async refresh(workspacePath: string): Promise<ScriptRuns> {
    const identity = nativePathIdentityKey(workspacePath);
    const model = this.runs({ workspacePath });
    await model.states.current.refresh();
    const runs = snapshot(model.states.current).value ?? {};
    this.apply(workspacePath, identity, runs);
    const settled = await Promise.allSettled(
      [...this.writes]
        .filter(([key]) => key.startsWith(`${identity}\u0000`))
        .map(([, write]) => write)
    );
    for (const result of settled) {
      if (result.status === 'rejected') {
        this.logger.warn?.(`refreshing observed script runs failed`, {
          workspacePath,
          error: result.reason,
        });
      }
    }
    return runs;
  }

  /** A wait response is also an observation; await its write before returning to the caller. */
  settle(workspacePath: string, run: ScriptRunState): Promise<void> {
    return this.recordRun(workspacePath, nativePathIdentityKey(workspacePath), run);
  }

  dispose(): void {
    for (const scope of this.watched.values()) void scope.dispose();
    this.watched.clear();
    this.seen.clear();
    this.writes.clear();
    void this.scope.dispose();
  }

  private apply(
    workspacePath: string,
    workspaceIdentity: string,
    runs: Record<string, ScriptRunState>
  ): void {
    const present = new Set<string>();
    for (const run of Object.values(runs)) {
      present.add(run.script);
      void this.recordRun(workspacePath, workspaceIdentity, run).catch((error) => {
        this.logger.warn?.(`recording observed ${run.script} run failed`, { workspacePath, error });
      });
    }
    // A previously seen run gone from the model without settling: the scripts worker
    // restarted underneath us. Settle it as cancelled so the step never hangs.
    for (const [key, previous] of [...this.seen.entries()]) {
      if (!key.startsWith(`${workspaceIdentity}\u0000`)) continue;
      const script = key.slice(workspaceIdentity.length + 1) as ScriptKind;
      if (present.has(script)) continue;
      this.seen.delete(key);
      if (previous.status === 'running') {
        const write = Promise.resolve(
          this.onRun({
            workspacePath,
            script,
            runId: previous.runId,
            status: 'cancelled',
            provenance: previous.provenance,
            message: 'Interrupted by a scripts runtime restart',
            outputTail: '',
          })
        );
        this.writes.set(key, write);
        void write.catch((error) => {
          this.logger.warn?.(`recording interrupted ${script} run failed`, {
            workspacePath,
            error,
          });
        });
      }
    }
  }

  private recordRun(
    workspacePath: string,
    workspaceIdentity: string,
    run: ScriptRunState
  ): Promise<void> {
    const key = `${workspaceIdentity}\u0000${run.script}`;
    const previous = this.seen.get(key);
    if (
      previous?.runId === run.runId &&
      (previous.status === run.status ||
        (previous.status !== 'running' && run.status === 'running'))
    ) {
      return this.writes.get(key) ?? Promise.resolve();
    }
    this.seen.set(key, { runId: run.runId, provenance: run.provenance, status: run.status });
    const write = Promise.resolve().then(() =>
      this.onRun({
        workspacePath,
        script: run.script,
        runId: run.runId,
        status: run.status,
        provenance: run.provenance,
        ...(run.message !== undefined ? { message: run.message } : {}),
        outputTail: run.outputTail,
      })
    );
    this.writes.set(key, write);
    void write.then(
      undefined,
      () => {
        if (this.writes.get(key) !== write) return;
        this.writes.delete(key);
        const current = this.seen.get(key);
        if (
          current?.runId === run.runId &&
          current.provenance === run.provenance &&
          current.status === run.status
        ) {
          this.seen.delete(key);
        }
      }
    );
    return write;
  }
}
