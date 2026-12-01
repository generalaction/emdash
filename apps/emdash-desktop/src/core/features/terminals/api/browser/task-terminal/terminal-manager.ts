import type { TerminalShellId } from '@emdash/core/primitives/terminal-shell/api';
import type { Disposable } from '@emdash/shared/concurrency';
import { toast } from '@emdash/ui/react/primitives';
import { ReplicaLog } from '@emdash/wire/live';
import { computed, makeObservable, observable, reaction, runInAction } from 'mobx';
import { makeFileLinkHandlers } from '@core/features/editor/api/browser/open-file-in-file-editor';
import {
  classifyLiveRuntimeObservation,
  type LiveRuntimeObservation,
} from '@core/features/projects/api/browser/live-runtime-observation';
import type { ProjectHostAccess } from '@core/features/projects/api/browser/stores/project-context';
import { getAppSettingValueSnapshot } from '@core/features/settings/api/browser/app-settings-client';
import type { TerminalRuntimeKey } from '@core/features/terminals/api';
import {
  getTerminalsClient,
  type TerminalsClient,
} from '@core/features/terminals/api/browser/client';
import {
  DroppedInputLog,
  FailedInputLog,
} from '@core/features/terminals/api/browser/pty/dropped-input-log';
import type { FrontendPtyConnector } from '@core/features/terminals/api/browser/pty/pty';
import {
  HELD_INPUT_MAX_AGE_MS,
  HELD_INPUT_MAX_CHARS,
  PtySession,
  type HeldInputRefusal,
} from '@core/features/terminals/api/browser/pty/pty-session';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import { Resource } from '@core/primitives/async-resource/browser/resource';
import { log } from '@core/primitives/logging/browser/logger';
import { makePtySessionId } from '@core/primitives/pty/api';
import { type CreateTerminalParams, type Terminal } from '@core/primitives/terminals/api';
import { nextTerminalName } from '../../../browser/task-terminal/terminal-tabs';

export class TerminalManagerStore implements Disposable {
  readonly projectId: string;
  readonly taskId: string;
  /** Data layer: plain Terminal records loaded from the main process. */
  readonly list: Resource<Terminal[]>;
  /** Data stores keyed by terminal id — populated by reaction on list.data. */
  terminals = observable.map<string, TerminalStore>();
  /** Session layer keyed by terminal id — created alongside data, connected lazily. */
  sessions = observable.map<string, PtySession>();
  // Shallow: TerminalKey values must stay plain objects so they can be
  // structured-cloned when posted over the wire (MobX proxies cannot).
  runtimeKeys = observable.map<string, TerminalRuntimeKey>({}, { deep: false });
  /** Terminals the Host is still creating, so their sessions attach after the creation. */
  private readonly creating = new Map<string, Promise<unknown>>();
  /**
   * Created here but not yet seen in a list: a list read before the Host recorded them may arrive
   * during or after the creation and must not evict them.
   */
  private readonly unlisted = new Set<string>();
  private readonly _disposeReaction: () => void;
  private readonly _disposeHostReaction: () => void;

  constructor(
    projectId: string,
    taskId: string,
    readonly hostAccess?: ProjectHostAccess
  ) {
    this.projectId = projectId;
    this.taskId = taskId;

    this.list = new Resource<Terminal[]>(async () => {
      const result = await (await getTerminalsClient()).list({ projectId, taskId });
      if (!result.success) throw new Error(terminalErrorMessage(result.error));
      return result.data;
    }, [{ kind: 'demand' }]);

    makeObservable(this, {
      terminals: observable,
      sessions: observable,
      runtimeKeys: observable,
      isLoaded: computed,
      observation: computed,
    });

    // Sync terminals and sessions maps whenever the resource data changes.
    // fireImmediately ensures the reaction runs once on construction to establish
    // the dependency on list.data, which triggers the demand-strategy load.
    this._disposeReaction = reaction(
      () => this.list.data,
      (data) => {
        if (!data) return;
        runInAction(() => {
          const incomingIds = new Set(data.map((t) => t.id));
          for (const id of incomingIds) this.unlisted.delete(id);

          // Add new entries (no connect()).
          for (const terminal of data) {
            if (!this.terminals.has(terminal.id)) {
              this.terminals.set(terminal.id, new TerminalStore(terminal));
            }
            if (!this.sessions.has(terminal.id)) {
              this.sessions.set(terminal.id, this.createSession(terminal));
            }
          }

          // Remove stale entries, except terminals created here that no list has included yet
          // (a failed creation removes them itself).
          const staleIds = Array.from(this.terminals.keys()).filter(
            (id) => !incomingIds.has(id) && !this.unlisted.has(id)
          );
          for (const id of staleIds) {
            this.sessions.get(id)?.destroy();
            this.sessions.delete(id);
            this.terminals.delete(id);
          }
        });
      },
      { fireImmediately: true }
    );
    const initialHost = this.hostAccess?.state;
    let lastHostGeneration = initialHost?.kind === 'ready' ? initialHost.hostGeneration : undefined;
    this._disposeHostReaction = reaction(
      () => this.hostAccess?.state,
      (state) => {
        if (state?.kind !== 'ready') {
          // Keys typed while the Host is unavailable never reach a session: held input must not be
          // joined to what is typed after it returns, whatever the generation does.
          for (const session of this.sessions.values()) session.interruptHeldInput();
          return;
        }
        this.list.invalidate();
        const changed = lastHostGeneration !== state.hostGeneration;
        lastHostGeneration = state.hostGeneration;
        for (const session of this.sessions.values()) {
          if (!changed) {
            session.resumeIfRequested();
            continue;
          }
          void session.refreshAttachment().catch((error) => {
            log.warn('Terminal attachment recovery failed', { error });
          });
        }
      }
    );
  }

  get isLoaded(): boolean {
    return this.list.data !== null;
  }

  get observation(): LiveRuntimeObservation<Terminal[]> {
    return classifyLiveRuntimeObservation(
      this.hostAccess?.state ?? { kind: 'ready', hostGeneration: 0 },
      this.list.data ?? undefined
    );
  }

  async createTerminal(params: CreateTerminalParams): Promise<Terminal> {
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    const defaultShell = getAppSettingValueSnapshot('terminal')?.defaultShell ?? 'system';
    const optimistic: Terminal = {
      id: params.id,
      projectId: params.projectId,
      taskId: params.taskId,
      shellId: params.shell ?? defaultShell,
      name: params.name,
    };

    runInAction(() => {
      this.terminals.set(params.id, new TerminalStore(optimistic));
      this.sessions.set(params.id, this.createSession(optimistic));
    });

    const created = (async () => {
      const result = await (await getTerminalsClient()).create(params);
      if (!result.success) throw new Error(terminalErrorMessage(result.error));
      const { terminal, key } = result.data;
      runInAction(() => {
        const store = this.terminals.get(params.id);
        if (store) {
          Object.assign(store.data, terminal);
        }
        this.runtimeKeys.set(params.id, key);
      });
      return terminal;
    })();
    this.creating.set(params.id, created);
    this.unlisted.add(params.id);
    try {
      return await created;
    } catch (err) {
      this.unlisted.delete(params.id);
      runInAction(() => {
        this.sessions.get(params.id)?.destroy();
        this.sessions.delete(params.id);
        this.terminals.delete(params.id);
      });
      throw err;
    } finally {
      this.creating.delete(params.id);
    }
  }

  /** `id` lets a caller show the new terminal before the Host has created it. */
  async createDefaultTerminal(
    shell?: TerminalShellId,
    id: string = crypto.randomUUID()
  ): Promise<Terminal> {
    const names = Array.from(this.terminals.values()).map((t) => t.data.name);
    const name = nextTerminalName(names);
    const params: CreateTerminalParams = {
      id,
      projectId: this.projectId,
      taskId: this.taskId,
      name,
    };
    if (shell !== undefined) params.shell = shell;
    return this.createTerminal(params);
  }

  async deleteTerminal(terminalId: string): Promise<void> {
    const store = this.terminals.get(terminalId);
    const session = this.sessions.get(terminalId);
    if (!store) return;

    // Keys typed into it while it was starting are never sent to a terminal being closed.
    session?.discardHeldInput();
    this.unlisted.delete(terminalId);
    runInAction(() => {
      this.terminals.delete(terminalId);
      this.sessions.delete(terminalId);
    });

    try {
      const result = await (
        await getTerminalsClient()
      ).delete({
        projectId: this.projectId,
        taskId: this.taskId,
        terminalId,
      });
      if (!result.success) throw new Error(terminalErrorMessage(result.error));
      session?.destroy();
    } catch (err) {
      runInAction(() => {
        this.terminals.set(terminalId, store);
        if (session) this.sessions.set(terminalId, session);
      });
      throw err;
    }
  }

  async hydrateTerminal(terminalId: string): Promise<void> {
    // A terminal shown while the Host is still creating it attaches once the creation is done; the
    // creation already spawned it and recorded its runtime key.
    const creating = this.creating.get(terminalId);
    if (creating) {
      await creating;
      return;
    }
    const store = this.terminals.get(terminalId);
    if (!store) return;
    if (this.hostAccess?.liveAction.kind === 'disabled') {
      throw new Error('Live actions are unavailable for this Project.');
    }
    const result = await (
      await getTerminalsClient()
    ).hydrate({
      projectId: this.projectId,
      taskId: this.taskId,
      terminalId,
    });
    if (!result.success) throw new Error(terminalErrorMessage(result.error));
    runInAction(() => {
      this.runtimeKeys.set(terminalId, result.data.key);
    });
  }

  dispose(): void {
    this._disposeReaction();
    this._disposeHostReaction();
    for (const session of this.sessions.values()) {
      session.destroy();
    }
    this.list.dispose();
  }

  async renameTerminal(terminalId: string, name: string): Promise<void> {
    const store = this.terminals.get(terminalId);
    if (!store) return;

    const previousName = store.data.name;

    runInAction(() => {
      store.data.name = name;
    });

    try {
      const result = await (await getTerminalsClient()).rename({ terminalId, name });
      if (!result.success) throw new Error(terminalErrorMessage(result.error));
    } catch (err) {
      runInAction(() => {
        store.data.name = previousName;
      });
      throw err;
    }
  }

  private createSession(terminal: Terminal): PtySession {
    const handlers = makeFileLinkHandlers(terminal.projectId, terminal.taskId);
    return new PtySession(
      makePtySessionId(terminal.projectId, terminal.taskId, terminal.id),
      () => this.hydrateTerminal(terminal.id),
      handlers.onOpenFile,
      handlers.onOpenExternal,
      createTerminalsConnector(
        terminal.id,
        () => this.ensureRuntimeKey(terminal.id),
        () => {
          const state = this.hostAccess?.state;
          return !state ? 0 : state.kind === 'ready' ? state.hostGeneration : undefined;
        }
      ),
      () => this.hostAccess?.liveAction.kind !== 'disabled',
      // Keys typed while the terminal starts or re-attaches are type-ahead (#3459).
      { holdInputWhileConnecting: true, onInputRefused: notifyInputRefused }
    );
  }

  private async ensureRuntimeKey(terminalId: string): Promise<TerminalRuntimeKey> {
    const existing = this.runtimeKeys.get(terminalId);
    if (existing) return existing;
    await this.hydrateTerminal(terminalId);
    const key = this.runtimeKeys.get(terminalId);
    if (!key) throw new Error(`Terminal ${terminalId} did not hydrate`);
    return key;
  }
}

export class TerminalStore {
  data: Terminal;

  constructor(terminal: Terminal) {
    this.data = terminal;
    makeObservable(this, { data: observable });
  }
}

function notifyInputRefused(reason: HeldInputRefusal): void {
  toast.warning('Some typed input was not sent', {
    description:
      reason === 'size'
        ? `The terminal was not ready yet, and input past ${HELD_INPUT_MAX_CHARS.toLocaleString('en-US')} characters is not kept. Type it again once it is ready.`
        : reason === 'age'
          ? `The terminal was not ready within ${HELD_INPUT_MAX_AGE_MS / 1000} s, so what was typed meanwhile was discarded.`
          : 'The connection dropped before the terminal was ready, so what was typed meanwhile was discarded.',
  });
}

function terminalErrorMessage(error: { type: string; message?: string }): string {
  return error.message ?? `Terminal operation failed: ${error.type}`;
}

function createTerminalsConnector(
  terminalId: string,
  key: () => Promise<TerminalRuntimeKey>,
  generation: () => number | undefined
): FrontendPtyConnector {
  let runtimePromise: Promise<TerminalsClient> | null = null;
  const dropped = new DroppedInputLog(
    'TerminalManagerStore: dropped terminal input while the host was unavailable',
    { terminalId }
  );
  const failedInput = new FailedInputLog(
    'TerminalManagerStore: terminal input calls failed or could not be confirmed',
    { terminalId }
  );
  const runtime = () => {
    runtimePromise ??= getTerminalsClient();
    return runtimePromise;
  };

  return {
    async connect(terminal) {
      const [terminalsRuntime, terminalKey] = await Promise.all([runtime(), key()]);
      const binding = new ReplicaLog(terminalsRuntime.output.handle(terminalKey), {
        store: createXtermLogSink(terminal),
      });
      try {
        await binding.ready;
      } catch (error) {
        void binding.dispose();
        throw error;
      }
      return () => {
        dropped.flush();
        failedInput.flush();
        void binding.dispose();
      };
    },
    sendInput(data: string) {
      const sentGeneration = generation();
      if (sentGeneration === undefined) {
        dropped.dropped(data);
        return;
      }
      dropped.flush();
      void Promise.all([runtime(), key()])
        .then(async ([terminalsRuntime, terminalKey]) => {
          if (generation() !== sentGeneration) {
            dropped.dropped(data);
            return;
          }
          const result = await terminalsRuntime.sendInput({ ...terminalKey, data });
          if (!result.success) {
            failedInput.failed(data, result.error);
          } else {
            failedInput.flush();
          }
        })
        .catch((error) => {
          failedInput.failed(data, error);
        });
    },
    resize(cols: number, rows: number) {
      void Promise.all([runtime(), key()])
        .then(async ([terminalsRuntime, terminalKey]) => {
          const result = await terminalsRuntime.resize({ ...terminalKey, cols, rows });
          if (!result.success) {
            log.warn('TerminalManagerStore: terminal resize failed', {
              terminalId: terminalKey.terminalId,
              error: result.error,
            });
          }
        })
        .catch((error) => {
          log.warn('TerminalManagerStore: failed to resize terminal', { error });
        });
    },
  };
}
