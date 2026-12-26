import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import type { Logger } from '@emdash/shared/logger';
import { blobSourceFromBytes, type BlobSource } from '@emdash/wire/rpc';
import { parsePortableRelativePath, type PortableRelativePath } from '#primitives/path/api';
import {
  gitErr,
  localBranchRefSchema,
  type BlameResult,
  type CheckoutHeadState,
  type CheckoutStatusState,
  type Commit,
  type CommitError,
  type CommitFile,
  type CommitOptions,
  type DiffTarget,
  type MergeBaseRange,
  type DownloadError,
  type DownloadMeta,
  type GitChange,
  type GitCommandError,
  type BoundGitFileContentKey,
  type GitFileContentState,
  type GitLogOptions,
  type GitLogResult,
  type PullError,
  type PushError,
  type PushOptions,
} from '#runtimes/git/api';
import { isPlainRemoteName } from '#runtimes/git/api/checkout/schemas';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';
import { blame as readBlame } from '#runtimes/git/node/checkout/ops/blame';
import { readGitFileContent } from '#runtimes/git/node/checkout/ops/content';
import {
  getMergeBase as readMergeBase,
  getChangedFiles as readChangedFiles,
} from '#runtimes/git/node/checkout/ops/diff';
import { readGitBlobDownload } from '#runtimes/git/node/checkout/ops/download';
import { computeHeadState } from '#runtimes/git/node/checkout/ops/head';
import {
  getCommit as readCommit,
  getCommitFiles as readCommitFiles,
  getLog as readLog,
} from '#runtimes/git/node/checkout/ops/log';
import { computeStatusState } from '#runtimes/git/node/checkout/ops/status';
import {
  UntrackedStatsCache,
  type UntrackedStatsOptions,
} from '#runtimes/git/node/checkout/ops/untracked-stats';
import { pushFailed } from '#runtimes/git/node/exec/errors';
import type { GitOperationContext } from '#runtimes/git/node/exec/operation-context';
import { execGitWithProgress } from '#runtimes/git/node/exec/transfer-progress';
import type { BoundExec } from '#services/exec/api';
import { assertSafeRevision, checkoutFailures, InvalidCheckoutPathError } from './errors';

/** Paths are file names, not patterns: `[id].tsx` must not also match `i.tsx`. */
const LITERAL_PATHSPECS = '--literal-pathspecs';

type GitCheckoutOptions = {
  identity: CheckoutIdentity;
  exec: BoundExec;
  untrackedStats?: UntrackedStatsOptions;
  logger?: Logger;
};

export class GitCheckout {
  readonly identity: CheckoutIdentity;
  private readonly exec: BoundExec;
  private readonly untrackedStats: UntrackedStatsCache;
  private readonly logger?: Logger;
  private readonly loggedUnrepresentablePaths = new Set<string>();

  constructor(options: GitCheckoutOptions) {
    this.identity = options.identity;
    this.exec = options.exec;
    this.untrackedStats = new UntrackedStatsCache(options.untrackedStats);
    this.logger = options.logger;
  }

  get checkoutRoot(): string {
    return this.identity.checkoutRoot;
  }

  get gitDir(): string {
    return this.identity.gitDir;
  }

  getStatus(): Promise<CheckoutStatusState> {
    return computeStatusState(
      this.exec,
      this.gitDir,
      {
        checkoutRoot: this.checkoutRoot,
        stats: this.untrackedStats,
      },
      this.logger,
      this.loggedUnrepresentablePaths
    );
  }

  getHead(): Promise<CheckoutHeadState> {
    return computeHeadState(this.exec);
  }

  // -- Staging ----------------------------------------------------------------

  async stage(paths: string[]): Promise<Result<void, GitCommandError>> {
    if (paths.length === 0) return ok(undefined);
    return this.commandMutation(() =>
      this.exec.exec([LITERAL_PATHSPECS, 'add', '--', ...this.toRelativePaths(paths)])
    );
  }

  async unstage(paths: string[]): Promise<Result<void, GitCommandError>> {
    if (paths.length === 0) return ok(undefined);
    return this.commandMutation(async () => {
      const relativePaths = this.toRelativePaths(paths);
      const renamedFrom = await this.getStagedRenameSources(relativePaths);
      await this.exec.exec([
        LITERAL_PATHSPECS,
        'reset',
        'HEAD',
        '--',
        ...relativePaths,
        ...renamedFrom,
      ]);
    });
  }

  async stageAll(): Promise<Result<void, GitCommandError>> {
    return this.commandMutation(() => this.exec.exec(['add', '-A']));
  }

  async unstageAll(): Promise<Result<void, GitCommandError>> {
    return this.commandMutation(async () => {
      try {
        await this.exec.exec(['reset', 'HEAD']);
      } catch (error) {
        if (!checkoutFailures.isUnbornHead(error)) throw error;
        await this.exec.exec(['rm', '-r', '--cached', '--', '.']).catch((rmError) => {
          if (!checkoutFailures.isPathNotMatched(rmError)) throw rmError;
        });
      }
    });
  }

  async revert(paths: string[]): Promise<Result<void, GitCommandError>> {
    if (paths.length === 0) return ok(undefined);
    return this.commandMutation(async () => {
      const relativePaths = this.toRelativePaths(paths);
      const indexedPaths = await this.getIndexedPaths(relativePaths);
      const headPaths = await this.getHeadPaths(relativePaths);
      const indexedPathSet = new Set(indexedPaths);
      const headOnlyPaths = headPaths.filter((filePath) => !indexedPathSet.has(filePath));
      if (indexedPaths.length > 0) {
        await this.exec.exec([LITERAL_PATHSPECS, 'checkout', '--', ...indexedPaths]);
      }
      if (headOnlyPaths.length > 0) {
        await this.exec.exec([LITERAL_PATHSPECS, 'checkout', 'HEAD', '--', ...headOnlyPaths]);
      }
      const trackedPathSet = new Set([...indexedPaths, ...headPaths]);
      const untrackedPaths = relativePaths.filter((filePath) => !trackedPathSet.has(filePath));
      if (untrackedPaths.length > 0) {
        await this.exec.exec([LITERAL_PATHSPECS, 'clean', '-fd', '--', ...untrackedPaths]);
      }
    });
  }

  /**
   * Discards every unstaged change: tracked files return to their staged content, untracked
   * files are removed. With unresolved conflicts there is no staged content to return to, so
   * the checkout is reset to HEAD.
   */
  async revertAll(): Promise<Result<void, GitCommandError>> {
    return this.commandMutation(async () => {
      try {
        await this.exec.exec(['checkout', '--', '.']);
      } catch (error) {
        if (checkoutFailures.isUnmergedPath(error)) {
          await this.exec.exec(['reset', '--hard', 'HEAD']);
        } else if (!checkoutFailures.isPathNotMatched(error)) {
          throw error;
        }
      }
      // Removed from the index but still on disk: restored as in `revert`, not cleaned.
      const headOnlyPaths = await this.getUntrackedHeadPaths();
      if (headOnlyPaths.length > 0) {
        await this.exec.exec([LITERAL_PATHSPECS, 'checkout', 'HEAD', '--', ...headOnlyPaths]);
      }
      await this.exec.exec(['clean', '-fd']);
    });
  }

  // -- Commit / history-changing operations -----------------------------------

  async commit(
    message: string,
    options: CommitOptions = {}
  ): Promise<Result<{ hash: string }, CommitError>> {
    try {
      await this.exec.exec([
        'commit',
        '-m',
        message,
        ...(options.amend ? ['--amend'] : []),
        ...(options.signoff ? ['--signoff'] : []),
        ...(options.noVerify ? ['--no-verify'] : []),
        ...(options.allowEmpty ? ['--allow-empty'] : []),
      ]);
      const { stdout } = await this.exec.exec(['rev-parse', 'HEAD']);
      return ok({ hash: stdout.trim() });
    } catch (error) {
      return checkoutFailures.commit(error);
    }
  }

  // -- Sync --------------------------------------------------------------------

  async push(
    options: PushOptions = {},
    context: GitOperationContext = {}
  ): Promise<Result<{ output: string }, PushError>> {
    if (options.remote) assertSafeRevision(options.remote);
    try {
      if (options.remote !== undefined && !(await this.isConfiguredRemote(options.remote))) {
        return err(unknownRemote(options.remote));
      }
      const args = ['push', '--progress'];
      if (options.force) args.push('--force-with-lease');
      if (options.remote) args.push(options.remote);
      const { stdout, stderr } = await execGitWithProgress(this.exec, args, context);
      return ok({ output: (stdout || stderr).trim() });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return pushFailed(error);
    }
  }

  async publish(
    remote: string,
    context: GitOperationContext = {}
  ): Promise<Result<{ output: string }, PushError>> {
    assertSafeRevision(remote);
    try {
      if (!(await this.isConfiguredRemote(remote))) return err(unknownRemote(remote));
      const { stdout } = await this.exec.exec(['symbolic-ref', 'HEAD']);
      const branchRef = localBranchRefSchema.parse(stdout.trim());
      const { stdout: pushStdout, stderr } = await execGitWithProgress(
        this.exec,
        ['push', '--progress', '--set-upstream', remote, `${branchRef}:${branchRef}`],
        context
      );
      return ok({ output: (pushStdout || stderr).trim() });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return pushFailed(error);
    }
  }

  /** Push and publish name a remote of this repository, never a URL or a path. */
  private async isConfiguredRemote(remote: string): Promise<boolean> {
    if (!isPlainRemoteName(remote)) return false;
    const { stdout } = await this.exec.exec(['remote']);
    return stdout.split('\n').some((name) => name.trim() === remote);
  }

  async pull(context: GitOperationContext = {}): Promise<Result<{ output: string }, PullError>> {
    try {
      const { stdout, stderr } = await execGitWithProgress(
        this.exec,
        ['pull', '--progress'],
        context
      );
      return ok({ output: (stdout || stderr).trim() });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return checkoutFailures.pull(error, await this.getConflictedPaths());
    }
  }

  // -- Diff reads -----------------------------------------------------------------

  async getChangedFiles(base: DiffTarget): Promise<GitChange[]> {
    return readChangedFiles(this.exec, base, (filePath) => this.toRelativePath(filePath));
  }

  getMergeBase(range: MergeBaseRange): Promise<string> {
    return readMergeBase(this.exec, range);
  }

  // -- Content / history reads ----------------------------------------------------

  getFileContent(key: BoundGitFileContentKey, signal?: AbortSignal): Promise<GitFileContentState> {
    return readGitFileContent(this.exec, this.toRelativePath(key.path), key.source, signal);
  }

  /** One-shot text read over the same machinery as the content live model. */
  async getFile(
    key: BoundGitFileContentKey
  ): Promise<Result<{ content: string | null }, GitCommandError>> {
    const state = await this.getFileContent(key);
    switch (state.kind) {
      case 'text':
        return ok({ content: state.content });
      case 'missing':
        return ok({ content: null });
      case 'binary':
        return gitErr.commandFailed(`Not a text file: ${key.path}; use download for binary reads`);
      case 'unavailable':
        return err(state.error);
    }
  }

  /** One-shot binary read; bytes are handed off as a blob source for the wire blob channel. */
  async download(
    key: BoundGitFileContentKey
  ): Promise<Result<{ meta: DownloadMeta; source: BlobSource }, DownloadError>> {
    const result = await readGitBlobDownload(this.exec, this.toRelativePath(key.path), key.source);
    if (!result.success) return result;
    return ok({ meta: result.data.meta, source: blobSourceFromBytes(result.data.bytes) });
  }

  async getLog(options: GitLogOptions = {}): Promise<GitLogResult> {
    return readLog(this.exec, options);
  }

  async getCommit(hash: string): Promise<Commit | null> {
    return readCommit(this.exec, hash);
  }

  async getCommitFiles(hash: string): Promise<CommitFile[]> {
    return readCommitFiles(this.exec, hash, (filePath) => this.toRelativePath(filePath));
  }

  async blame(filePath: string, ref?: string): Promise<Result<BlameResult, GitCommandError>> {
    try {
      return await readBlame(this.exec, this.toRelativePath(filePath), ref);
    } catch (error) {
      return checkoutFailures.command(error);
    }
  }

  // -- Internals --------------------------------------------------------------------

  private async commandMutation(
    run: () => Promise<unknown>
  ): Promise<Result<void, GitCommandError>> {
    try {
      await run();
      return ok(undefined);
    } catch (error) {
      return checkoutFailures.command(error);
    }
  }

  private async getConflictedPaths(): Promise<PortableRelativePath[] | undefined> {
    let stdout: string;
    try {
      ({ stdout } = await this.exec.exec(['diff', '--name-only', '-z', '--diff-filter=U']));
    } catch {
      return undefined;
    }
    if (!stdout || !stdout.endsWith('\0')) return undefined;
    const paths: PortableRelativePath[] = [];
    for (const filePath of stdout.slice(0, -1).split('\0')) {
      if (!filePath) continue;
      try {
        paths.push(this.toRelativePath(filePath));
      } catch {
        // Advisory conflict list: skip unparseable entries rather than masking the pull error.
      }
    }
    return paths.length > 0 ? paths : undefined;
  }

  private async getIndexedPaths(paths: string[]): Promise<string[]> {
    const { stdout } = await this.exec.exec([LITERAL_PATHSPECS, 'ls-files', '-z', '--', ...paths]);
    return [...new Set(stdout.split('\0').filter(Boolean))];
  }

  /**
   * The old names of staged renames to `paths`. A rename is one staged change under its new
   * name; unstaging only that name leaves the deletion of the old one staged.
   */
  private async getStagedRenameSources(paths: string[]): Promise<string[]> {
    const { stdout } = await this.exec.exec([
      'diff',
      '--cached',
      '--name-status',
      '--diff-filter=R',
      '-z',
    ]);
    const requested = new Set(paths);
    const sources: string[] = [];
    // Each rename is three records: the score, the old name and the new name.
    const records = stdout.split('\0');
    for (let i = 0; i + 2 < records.length; i += 3) {
      if (requested.has(records[i + 2]!)) sources.push(records[i + 1]!);
    }
    return sources;
  }

  /** Paths whose deletion is staged while a file is still there. */
  private async getUntrackedHeadPaths(): Promise<string[]> {
    const { stdout: deleted } = await this.exec.exec([
      'diff',
      '--cached',
      '--name-only',
      '--no-renames',
      '--diff-filter=D',
      '-z',
    ]);
    if (!deleted) return [];
    const { stdout: untracked } = await this.exec.exec([
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
    ]);
    const untrackedPaths = new Set(untracked.split('\0'));
    return deleted.split('\0').filter((filePath) => filePath && untrackedPaths.has(filePath));
  }

  private async getHeadPaths(paths: string[]): Promise<string[]> {
    try {
      const { stdout } = await this.exec.exec([
        LITERAL_PATHSPECS,
        'ls-tree',
        '-z',
        '--name-only',
        'HEAD',
        '--',
        ...paths,
      ]);
      return [...new Set(stdout.split('\0').filter(Boolean))];
    } catch (error) {
      if (!checkoutFailures.isUnbornHead(error)) throw error;
      return [];
    }
  }

  private toRelativePath(filePath: string): PortableRelativePath {
    const parsed = parsePortableRelativePath(filePath, { unicodeNormalization: 'preserve' });
    if (!parsed.success || !parsed.data || (path.sep === '\\' && parsed.data.includes('\\'))) {
      throw new InvalidCheckoutPathError(filePath);
    }
    return parsed.data;
  }

  private toRelativePaths(paths: string[]): PortableRelativePath[] {
    return paths.map((filePath) => this.toRelativePath(filePath));
  }
}

function unknownRemote(remote: string): PushError {
  return { type: 'no_remote', message: `"${remote}" is not a remote of this repository.` };
}
