import type { Result, Unsubscribe } from '@emdash/shared';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { runWithTimeout, type Clock } from '@emdash/shared/scheduling';
import type { BlobSource } from '@emdash/wire/rpc';
import { query, type ExposedMutationContext, type Query, type Revision } from '@emdash/wire/state';
import type { PortableRelativePath } from '#primitives/path/api';
import {
  type gitCheckoutContract,
  type BlameResult,
  type BoundGitFileContentKey,
  type CheckoutHeadState,
  type CheckoutStatusState,
  type Commit,
  type CommitFile,
  type DiffTarget,
  type MergeBaseRange,
  type DownloadError,
  type DownloadMeta,
  type GitChange,
  type GitCommandError,
  type GitLogOptions,
  type GitLogResult,
} from '#runtimes/git/api';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';
import type { GitOperationContext } from '#runtimes/git/node/exec/operation-context';
import type { RepositoryResource } from '#runtimes/git/node/repository/repository-resource';
import {
  classifyGitWatchEvents,
  type WorktreeWatchEffects,
} from '#runtimes/git/node/repository/watch-classifier';
import {
  gitMetadataWatchProfile,
  type IWatchService,
  type WatchHandle,
} from '#services/fs-watch/api';
import { GitFileContentRegistry } from './file-content-registry';
import type { GitCheckout } from './git-checkout';

const WATCH_DEBOUNCE_MS = 100;
const REVALIDATE_INTERVAL_MS = 5 * 60_000;
const MUTATION_OBSERVATION_TIMEOUT_MS = 5_000;

type CheckoutModel = typeof gitCheckoutContract.model;
type CheckoutStateName = Extract<keyof CheckoutModel['states'], string>;
type CheckoutMutationName = Extract<keyof CheckoutModel['mutations'], string>;
type CheckoutMutationContext<Name extends CheckoutMutationName> = ExposedMutationContext<
  CheckoutModel,
  Name
>;

export type CheckoutResourceOptions = Readonly<{
  identity: CheckoutIdentity;
  commands: GitCheckout;
  repository: RepositoryResource;
  watcher: IWatchService;
  /** Workspace-content profile ignore globs; see `workspaceContentWatchIgnore`. */
  watchIgnore: readonly string[];
  onError?: (context: string, error: unknown) => void;
  clock?: Clock;
  maxFileContentStates?: number;
}>;

/** One canonical checkout, including commands, live state, ordering, and reconciliation. */
export class CheckoutResource {
  readonly identity: CheckoutIdentity;
  readonly repository: RepositoryResource;

  private readonly commands: GitCheckout;
  private readonly statesScope = createScope({ label: 'git-checkout-states' });
  private readonly states: {
    status: Query<CheckoutStatusState>;
    head: Query<CheckoutHeadState>;
  };
  private readonly fileContents: GitFileContentRegistry;
  private readonly worktreeWatch: WatchHandle;
  private readonly gitDirWatch: WatchHandle | undefined;
  private readonly unregister: Unsubscribe;
  private readonly clock?: Clock;
  private readonly onError: (context: string, error: unknown) => void;
  private disposed = false;

  static async create(options: CheckoutResourceOptions): Promise<CheckoutResource> {
    return new CheckoutResource(options);
  }

  private constructor(options: CheckoutResourceOptions) {
    this.identity = options.identity;
    this.commands = options.commands;
    this.repository = options.repository;
    this.clock = options.clock;
    this.onError = options.onError ?? (() => {});
    this.states = {
      status: this.computed('status', () => this.commands.getStatus()),
      head: this.computed('head', () => this.commands.getHead()),
    };
    this.fileContents = new GitFileContentRegistry({
      commands: this.commands,
      execute: (run, signal) => this.repository.readContent(signal, run),
      maxEntries: options.maxFileContentStates,
      onError: this.onError,
    });
    this.worktreeWatch = this.attachWorktreeWatch(options.watcher, options.watchIgnore);
    this.gitDirWatch = this.attachGitDirWatch(options.watcher);
    this.unregister = this.repository.registerCheckout(this);
  }

  state(name: 'status'): Query<CheckoutStatusState>;
  state(name: 'head'): Query<CheckoutHeadState>;
  state(name: CheckoutStateName) {
    return this.states[name];
  }

  refresh(name: CheckoutStateName, mutationId?: string): Promise<Revision> {
    return this.states[name].refresh({ mutationIds: mutationId ? [mutationId] : undefined });
  }

  invalidate(name: CheckoutStateName): void {
    this.states[name].invalidate();
  }

  fileContent(key: BoundGitFileContentKey, scope: Scope) {
    this.assertActive();
    return this.fileContents.state(key, scope);
  }

  getChangedFiles(target: DiffTarget): Promise<GitChange[]> {
    this.assertActive();
    return this.commands.getChangedFiles(target);
  }

  getMergeBase(range: MergeBaseRange): Promise<string> {
    this.assertActive();
    return this.commands.getMergeBase(range);
  }

  getFile(
    key: BoundGitFileContentKey
  ): Promise<Result<{ content: string | null }, GitCommandError>> {
    this.assertActive();
    return this.commands.getFile(key);
  }

  download(
    key: BoundGitFileContentKey
  ): Promise<Result<{ meta: DownloadMeta; source: BlobSource }, DownloadError>> {
    this.assertActive();
    return this.commands.download(key);
  }

  getLog(options?: GitLogOptions): Promise<GitLogResult> {
    this.assertActive();
    return this.commands.getLog(options);
  }

  getCommit(hash: string): Promise<Commit | null> {
    this.assertActive();
    return this.commands.getCommit(hash);
  }

  getCommitFiles(hash: string): Promise<CommitFile[]> {
    this.assertActive();
    return this.commands.getCommitFiles(hash);
  }

  blame(filePath: string, ref?: string): Promise<Result<BlameResult, GitCommandError>> {
    this.assertActive();
    return this.commands.blame(filePath, ref);
  }

  async stage(context: CheckoutMutationContext<'stage'>) {
    const result = await this.execute(() => this.commands.stage(context.input.paths));
    if (result.success) {
      await this.settleAfterMutation('status', () =>
        this.settleIndexChange(context, context.input.paths)
      );
    }
    return result;
  }

  async unstage(context: CheckoutMutationContext<'unstage'>) {
    const result = await this.execute(() => this.commands.unstage(context.input.paths));
    if (result.success) {
      await this.settleAfterMutation('status', () =>
        this.settleIndexChange(context, context.input.paths)
      );
    }
    return result;
  }

  async stageAll(context: CheckoutMutationContext<'stageAll'>) {
    const result = await this.execute(() => this.commands.stageAll());
    if (result.success) {
      await this.settleAfterMutation('status', () => this.settleIndexChange(context, 'all'));
    }
    return result;
  }

  async unstageAll(context: CheckoutMutationContext<'unstageAll'>) {
    const result = await this.execute(() => this.commands.unstageAll());
    if (result.success) {
      await this.settleAfterMutation('status', () => this.settleIndexChange(context, 'all'));
    }
    return result;
  }

  async revert(context: CheckoutMutationContext<'revert'>) {
    const result = await this.execute(() => this.commands.revert(context.input.paths));
    this.fileContents.invalidate(context.input.paths, 'index');
    if (result.success) await this.settleContentChange(context);
    else this.invalidate('status');
    return result;
  }

  async revertAll(context: CheckoutMutationContext<'revertAll'>) {
    const result = await this.execute(() => this.commands.revertAll());
    this.fileContents.invalidate('all', 'index');
    if (result.success) await this.settleContentChange(context);
    else this.invalidate('status');
    return result;
  }

  async commit(context: CheckoutMutationContext<'commit'>) {
    const result = await this.execute(() =>
      this.commands.commit(context.input.message, context.input.options)
    );
    if (result.success) await this.settleHistoryChange(context);
    else this.historyChanged();
    return result;
  }

  async push(options: Parameters<GitCheckout['push']>[0], context: GitOperationContext) {
    const result = await this.execute(() => this.commands.push(options, context));
    if (result.success) {
      await this.settleAfterMutation('head', () => this.refresh('head'));
      this.repository.invalidate('refs');
    }
    return result;
  }

  async publish(remote: string, context: GitOperationContext) {
    const result = await this.execute(() => this.commands.publish(remote, context));
    if (result.success) {
      await this.settleAfterMutation('head', () => this.refresh('head'));
      this.repository.invalidate('refs');
    }
    return result;
  }

  async pull(context: GitOperationContext) {
    const result = await this.execute(() => this.commands.pull(context), true);
    this.syncChanged();
    return result;
  }

  invalidateRepositoryHistory(): void {
    this.invalidate('status');
    this.invalidate('head');
    this.fileContents.invalidate('all', 'refs');
  }

  applyRepositoryWatchEffects(effects: WorktreeWatchEffects): void {
    if (effects.status) this.invalidate('status');
    if (effects.head) this.invalidate('head');
    if (effects.head) this.fileContents.invalidate('all', 'refs');
    if (effects.status) this.fileContents.invalidate('all', 'index');
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unregister();
    await Promise.all([this.worktreeWatch.release(), this.gitDirWatch?.release()]);
    await this.statesScope.dispose();
    this.fileContents.dispose();
  }

  private execute<T>(run: () => Promise<T>, objectTransfer = false): Promise<T> {
    this.assertActive();
    return this.repository.execute(run, objectTransfer);
  }

  private async settleIndexChange(
    context:
      | CheckoutMutationContext<'stage'>
      | CheckoutMutationContext<'unstage'>
      | CheckoutMutationContext<'stageAll'>
      | CheckoutMutationContext<'unstageAll'>,
    paths: 'all' | readonly PortableRelativePath[]
  ): Promise<void> {
    await context.observed('status', this.refresh('status', context.mutationId));
    this.fileContents.invalidate(paths, 'index');
  }

  private async settleAfterMutation(
    name: CheckoutStateName,
    settle: () => Promise<void | Revision>
  ): Promise<void> {
    try {
      await settle();
    } catch (error) {
      this.onError(`observe ${name} after mutation in ${this.identity.checkoutRoot}`, error);
      this.invalidate(name);
    }
  }

  private settleContentChange(
    context: CheckoutMutationContext<'revert' | 'revertAll'>
  ): Promise<void> {
    return this.observeMutationState(context, 'status');
  }

  private async settleHistoryChange(context: CheckoutMutationContext<'commit'>): Promise<void> {
    this.fileContents.invalidate('all', 'history');
    this.repository.invalidate('refs');
    await Promise.all([
      this.observeMutationState(context, 'head'),
      this.observeMutationState(context, 'status'),
    ]);
  }

  private async observeMutationState(
    context: CheckoutMutationContext<'revert' | 'revertAll' | 'commit'>,
    name: CheckoutStateName
  ): Promise<void> {
    try {
      await runWithTimeout(
        async (signal) => {
          const revision = await this.refresh(name, context.mutationId);
          signal.throwIfAborted();
          await context.observed(name, revision);
        },
        { timeoutMs: MUTATION_OBSERVATION_TIMEOUT_MS, clock: this.clock }
      );
    } catch (error) {
      // Git already applied the change. Report the refresh problem and return the
      // mutation result with whatever state cursors could be observed.
      this.onError(`observe ${name} after mutation in ${this.identity.checkoutRoot}`, error);
    }
  }

  private historyChanged(): void {
    this.invalidate('status');
    this.invalidate('head');
    this.fileContents.invalidate('all', 'history');
  }

  private syncChanged(): void {
    this.invalidateRepositoryHistory();
    this.fileContents.invalidate('all', 'history');
    this.repository.invalidate('refs');
  }

  private attachWorktreeWatch(watcher: IWatchService, ignore: readonly string[]): WatchHandle {
    const context = `watch ${this.identity.checkoutRoot}`;
    const handle = watcher.watch(
      this.identity.checkoutRoot,
      (events) => this.onWorktreeEvents(events),
      {
        ignore: [...ignore],
        onResync: () => this.onWorktreeResync(),
      }
    );
    void handle.ready().then(
      (attached) => {
        if (this.disposed) return;
        if (!attached.success) {
          this.onError(context, attached.error);
          return;
        }
        this.onWorktreeResync();
      },
      (error: unknown) => {
        if (!this.disposed) this.onError(context, error);
      }
    );
    return handle;
  }

  /**
   * A linked worktree's own Git folder (`<common>/worktrees/<name>`) holds its `index` and `HEAD`.
   * The repository's recursive watch misses changes there when `worktrees/` was created after that
   * watch started (Linux inotify), so the checkout watches the folder itself, which exists by now.
   */
  private attachGitDirWatch(watcher: IWatchService): WatchHandle | undefined {
    const { gitDir, gitCommonDir, checkoutId, checkoutRoot } = this.identity;
    if (gitDir === gitCommonDir) return undefined; // Identity paths are canonical.
    const layout = {
      gitCommonDir,
      worktrees: [{ id: checkoutId, gitDir, worktree: checkoutRoot }],
    };
    const apply = (effects: WorktreeWatchEffects | undefined) => {
      if (effects && !this.disposed) this.applyRepositoryWatchEffects(effects);
    };
    const handle = watcher.watch(
      gitDir,
      (events) => apply(classifyGitWatchEvents(events, layout).worktrees.get(checkoutId)),
      { ...gitMetadataWatchProfile(), onResync: () => apply({ status: true, head: true }) }
    );
    void handle.ready().then(
      (attached) => {
        if (attached.success) apply({ status: true, head: true });
        else if (!this.disposed) this.onError(`watch ${gitDir}`, attached.error);
      },
      (error: unknown) => {
        if (!this.disposed) this.onError(`watch ${gitDir}`, error);
      }
    );
    return handle;
  }

  private onWorktreeEvents(_events: { path: string }[]): void {
    this.invalidate('status');
  }

  private onWorktreeResync(): void {
    this.invalidate('status');
    this.invalidate('head');
  }

  private computed<T>(name: string, compute: () => Promise<T>): Query<T> {
    return query({
      fetch: async () => this.repository.execute(compute),
      debounceMs: WATCH_DEBOUNCE_MS,
      revalidateEveryMs: REVALIDATE_INTERVAL_MS,
      scope: this.statesScope,
      onError: (error) => this.onError(`${name} ${this.identity.checkoutRoot}`, error),
    });
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('CheckoutResource is disposed');
  }
}
