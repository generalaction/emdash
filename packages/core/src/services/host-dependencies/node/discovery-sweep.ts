import type { Logger } from '@emdash/shared/logger';
import { systemClock } from '@emdash/shared/scheduling';
import type { IExecutionContext } from '#primitives/exec/api';
import type {
  HostDependencyDefinition,
  HostDependencyViewResult,
  HostElevation,
} from '#primitives/host-dependencies/api';

// Keep the interactive read well inside Wire's 30s default, independently of queue size.
export const REFRESH_WAIT_MS = 8_000;
const SWEEP_BUDGET_MS = 90_000;
const RETRY_DELAY_MS = 1_000;

export type ProbeExec = Pick<IExecutionContext, 'exec'>;
type SweepOptions = {
  definitions: HostDependencyDefinition[];
  exec: ProbeExec;
  signal: AbortSignal;
  logger?: Logger;
  probe: (
    def: HostDependencyDefinition,
    exec: ProbeExec,
    signal: AbortSignal,
    retry: () => void
  ) => Promise<HostDependencyViewResult>;
  elevation: (exec: ProbeExec, signal: AbortSignal) => Promise<HostElevation | null>;
  publish: () => void;
};

/** One owner for both passes, including the time spent waiting for children to terminate. */
export class DiscoverySweep {
  readonly views = new Map<string, HostDependencyViewResult>();
  readonly superseded = new Set<string>();
  elevation: HostElevation | null | undefined;
  private markReady!: () => void;
  readonly ready = new Promise<void>((resolve) => {
    this.markReady = resolve;
  });

  async run(options: SweepOptions): Promise<void> {
    const budget = new AbortController();
    const signal = AbortSignal.any([options.signal, budget.signal]);
    const publish = () => {
      if (!options.signal.aborted) options.publish();
      this.markReady();
    };
    const failures = new Map<string, number>();
    let failedAttempts = 0;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(wait);
      clearTimeout(stop);
      options.signal.removeEventListener('abort', finish);
      if (!options.signal.aborted && failures.size) {
        options.logger?.warn('Host dependency lookups failed during discovery', {
          count: failedAttempts,
          commands: [...failures.keys()],
          longestDurationMs: Math.max(...failures.values()),
        });
      }
      publish();
    };
    const wait = setTimeout(publish, REFRESH_WAIT_MS);
    const stop = setTimeout(() => {
      budget.abort();
      finish();
    }, SWEEP_BUDGET_MS);
    options.signal.addEventListener('abort', finish, { once: true });
    const retry = new Set<HostDependencyDefinition>();
    const boundExec: ProbeExec = {
      exec: (file, args, opts) => {
        signal.throwIfAborted();
        return options.exec.exec(file, args, { ...opts, signal });
      },
    };

    // Keep completed calls within a definition for its retry. Don't run successful
    // aliases, confirmed misses, or their realpath lookups a second time.
    const probes = options.definitions.map((def) => {
      const completed = new Map<string, ReturnType<ProbeExec['exec']>>();
      const failedKeys = new Set<string>();
      const exec: ProbeExec = {
        exec: (file, args = [], opts) => {
          const key = JSON.stringify([file, args]);
          const cached = completed.get(key);
          if (cached) return cached;
          const start = Date.now();
          const pending = boundExec.exec(file, args, opts).catch((error: unknown) => {
            if (file === 'where' || file === 'which') {
              const miss = error instanceof Error && 'exitCode' in error && error.exitCode === 1;
              if (
                !miss &&
                !signal.aborted &&
                !(error instanceof Error && error.name === 'AbortError')
              ) {
                failedKeys.add(key);
                retry.add(def);
                const command = [file, ...args].join(' ');
                failedAttempts++;
                failures.set(command, Math.max(failures.get(command) ?? 0, Date.now() - start));
              }
            }
            throw error;
          });
          completed.set(key, pending);
          return pending;
        },
      };
      return async (secondPass: boolean) => {
        if (signal.aborted || this.superseded.has(def.id) || (secondPass && !retry.has(def)))
          return;
        if (secondPass) for (const key of failedKeys) completed.delete(key);
        const view = await options.probe(def, exec, signal, () => retry.add(def));
        if (signal.aborted || this.superseded.has(def.id)) return;
        this.views.set(def.id, view);
      };
    });

    try {
      await Promise.allSettled([
        ...probes.map((probe) => probe(false)),
        options.elevation(boundExec, signal).then((value) => {
          if (!signal.aborted) this.elevation = value;
        }),
      ]);
      if (!signal.aborted && retry.size > 0) {
        publish();
        await systemClock.sleep(RETRY_DELAY_MS, { signal });
        await Promise.allSettled(probes.map((probe) => probe(true)));
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      finish();
    }
  }
}
