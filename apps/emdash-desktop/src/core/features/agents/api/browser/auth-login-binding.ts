import type { HostRef } from '@emdash/core/primitives/host/api';
import type { AgentConfigList, AuthStatusModelState } from '@emdash/core/runtimes/agent-config/api';
import type { Result } from '@emdash/shared';
import { createScope, type Run, type Scope } from '@emdash/shared/concurrency';
import { ReplicaLog } from '@emdash/wire/live';
import { WireError } from '@emdash/wire/rpc';
import { remote, whenReady, type Readable } from '@emdash/wire/state';
import type { Terminal } from '@xterm/xterm';
import { observable } from 'mobx';
import { agentsContract } from '@core/features/agents/api';
import { getAgentsClient, type AgentsRpcClient } from '@core/features/agents/api/browser/client';
import { createXtermLogSink } from '@core/features/terminals/api/browser/pty/xterm-log-sink';
import { observeReadableInAction } from '@core/primitives/wire/browser/mobx-readable';

type AuthStatusHandle = {
  readonly ready: Promise<void>;
  current(): AuthStatusModelState;
  /** True once the login started after `trackLogin` has ended successfully while signed in. */
  loginSucceeded(): boolean;
  canSkipOutput(): boolean;
  trackLogin(): void;
  dispose(): Promise<void>;
};

export class AcpAuthLoginBinding {
  private constructor(
    private readonly scope: Scope,
    private readonly client: AgentsRpcClient,
    readonly host: HostRef,
    readonly providerId: string,
    readonly status: AuthStatusHandle,
    readonly hasOutput: boolean,
    private readonly cancellation: { cancelOnDispose: boolean }
  ) {}

  private resizeRun: Run<unknown> | undefined;

  static async create(args: {
    host: HostRef;
    providerId: string;
    methodId: string;
    terminal: Pick<Terminal, 'reset' | 'write'>;
    /**
     * Grid measured from the mounted terminal, so the login PTY spawns at the
     * right size instead of emitting a burst of wrongly-wrapped output at the
     * server default. Omitted when the terminal could not be measured yet;
     * the post-attach resize then converges the PTY.
     */
    initialDims?: { cols: number; rows: number };
  }): Promise<AcpAuthLoginBinding> {
    const scope = createScope({ label: `auth-login:${args.providerId}` });
    const cancellation = { cancelOnDispose: true };
    try {
      const client = await getAgentsClient();
      // Registered before startLogin: if the call succeeds server-side but
      // throws client-side (e.g. response validation), disposal must still
      // cancel the login PTY on the host. Cancelling a login that never
      // started is a harmless no-op error.
      scope.add(() => {
        if (!cancellation.cancelOnDispose) return;
        return client
          .cancelLogin({ host: args.host, providerId: args.providerId })
          .then(() => undefined);
      });
      const key = { host: args.host, providerId: args.providerId };
      const auth = remote(agentsContract.auth, client.auth, {
        scope,
        lingerMs: 15_000,
      });
      const status = createAuthStatusHandle(
        args.providerId,
        auth({ host: args.host }).states.list,
        scope
      );
      // Watch status before the login starts, so a login that ends before anyone renders is seen.
      await scope.run('attach-status', () => status.ready).value();
      status.trackLogin();
      const result = await client.startLogin(
        {
          host: args.host,
          providerId: args.providerId,
          methodId: args.methodId,
          ...(args.initialDims ?? {}),
        },
        { signal: scope.signal }
      );
      if (!result.success) throw new Error(errorMessage(result));

      const output = new ReplicaLog(client.loginOutput.handle(key), {
        store: createXtermLogSink(args.terminal),
      });
      scope.add(() => output.dispose());

      let hasOutput = true;
      const ready = output.ready.catch((error: unknown) => {
        // The host releases output between publishing the exit and refreshing auth.
        // Keep watching status in that window. Only loginSucceeded can complete the dialog.
        if (error instanceof WireError && error.code === 'NOT_FOUND' && status.canSkipOutput()) {
          hasOutput = false;
          return output.dispose();
        }
        throw error;
      });
      await scope.run('attach-output', () => ready).value();

      return new AcpAuthLoginBinding(
        scope,
        client,
        args.host,
        args.providerId,
        status,
        hasOutput,
        cancellation
      );
    } catch (error) {
      await scope.dispose(error);
      throw error;
    }
  }

  sendInput(data: string): void {
    if (!this.hasOutput || this.scope.disposed) return;
    this.scope.run('send-login-input', (signal) =>
      this.client.sendLoginInput({ host: this.host, providerId: this.providerId, data }, { signal })
    );
  }

  resize(cols: number, rows: number): void {
    if (!this.hasOutput || this.scope.disposed) return;
    this.resizeRun?.cancel(new Error('Login resize superseded'));
    const run = this.scope.run('resize-login', (signal) =>
      this.client.resizeLogin(
        { host: this.host, providerId: this.providerId, cols, rows },
        { signal }
      )
    );
    this.resizeRun = run;
    void run.exit.then(() => {
      if (this.resizeRun === run) this.resizeRun = undefined;
    });
  }

  markUrlHandled(urlId: string): void {
    if (this.scope.disposed) return;
    this.scope.run('mark-url-handled', (signal) =>
      this.client.markUrlHandled(
        { host: this.host, providerId: this.providerId, urlId },
        { signal }
      )
    );
  }

  dispose(cancel = true): Promise<void> {
    this.cancellation.cancelOnDispose = cancel;
    return this.scope.dispose();
  }
}

const UNKNOWN_AUTH: AuthStatusModelState = { status: { kind: 'unknown' }, login: null };

function createAuthStatusHandle(
  providerId: string,
  agents: Readable<AgentConfigList | undefined>,
  parentScope: Scope
): AuthStatusHandle {
  const scope = parentScope.child(`auth-status:${providerId}`);
  const current = observable.box<AgentConfigList>({}, { deep: false });
  const read = () => current.get()[providerId]?.auth ?? UNKNOWN_AUTH;
  let login: LoginTracking | undefined;
  observeReadableInAction(
    agents,
    (snapshot) => {
      const next = snapshot.value?.[providerId]?.auth ?? UNKNOWN_AUTH;
      if (login) trackLoginOutcome(login, next);
      current.set(snapshot.value ?? {});
    },
    { scope }
  );
  return {
    ready: whenReady(agents, { scope }).then(() => undefined),
    current: read,
    loginSucceeded: () => login?.succeeded ?? false,
    canSkipOutput: () => {
      // An earlier probe can clear a running login before its exit is published.
      // Status alone is enough for the attached terminal, never for a missing log.
      if (login?.succeeded) return login.verifiedExit === true;
      const record = read().login;
      return (
        record?.startedAt === login?.startedAt &&
        record?.exit?.exitCode === 0 &&
        record.exit.signal === null
      );
    },
    trackLogin: () => {
      const previous = read();
      login = { before: previous.login?.startedAt, previous, succeeded: false };
    },
    dispose: () => scope.dispose(),
  };
}

type LoginTracking = {
  /** A login already running before ours started; it is never ours. */
  readonly before: number | undefined;
  startedAt?: number;
  previous: AuthStatusModelState;
  succeeded: boolean;
  verifiedExit?: boolean;
};

function trackLoginOutcome(login: LoginTracking, state: AuthStatusModelState): void {
  const previous = login.previous;
  login.previous = state;
  if (login.succeeded) return;
  // Ours is the first login to appear after `trackLogin`; a later one belongs to someone else.
  if (login.startedAt === undefined && state.login && state.login.startedAt !== login.before) {
    login.startedAt = state.login.startedAt;
  }
  if (login.startedAt === undefined || state.status.kind !== 'authenticated') return;
  // The host publishes the PTY exit first, then clears login on an authenticated refresh.
  const exit = previous.login?.exit;
  login.succeeded =
    (state.login ?? previous.login)?.startedAt === login.startedAt &&
    (exit
      ? exit.exitCode === 0 && exit.signal === null && state.login === null
      : previous.status.kind !== 'authenticated');
  login.verifiedExit = login.succeeded && Boolean(exit);
}

function errorMessage(result: Result<unknown, { type: string; message?: string }>): string {
  if (result.success) return '';
  return result.error.message ?? result.error.type;
}
