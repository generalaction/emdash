import { ok, type Result } from '@emdash/shared';
import { listGitWorktrees } from '#primitives/git/api';
import {
  type FetchError,
  type FetchPrForReviewError,
  type FetchPrForReviewOptions,
  type GitCommandError,
  type GitRefsState,
  type GitRemotesState,
  type GitWorktreesState,
} from '#runtimes/git/api';
import type { RepositoryIdentity } from '#runtimes/git/node/allocation/identity';
import { toHostAbsolutePath } from '#runtimes/git/node/allocation/paths';
import { assertSafeGitRemoteUrl, assertSafeRevision } from '#runtimes/git/node/checkout/errors';
import { commandFailed, gitFailure } from '#runtimes/git/node/exec/errors';
import type { GitOperationContext } from '#runtimes/git/node/exec/operation-context';
import {
  execGitWithProgress,
  throwIfGitOpAborted,
} from '#runtimes/git/node/exec/transfer-progress';
import { computeRefsState } from '#runtimes/git/node/repository/ops/refs';
import {
  computeRemotesState,
  remoteNameForRepositoryUrl,
} from '#runtimes/git/node/repository/ops/remotes';
import { toWorktreeSummaries } from '#runtimes/git/node/repository/ops/worktrees';
import { type BoundExec } from '#services/exec/api';
import { repositoryFailures } from './errors';
import { deleteHiddenPrRef } from './ops/hidden-pr-ref';

type GitRepositoryOptions = {
  identity: RepositoryIdentity;
  exec: BoundExec;
};

/**
 * A repository (shared `.git` directory) capability. It knows Git commands and
 * fresh reads; live-state ownership lives in the repository live-model runtime.
 */
export class GitRepository {
  readonly identity: RepositoryIdentity;
  private readonly exec: BoundExec;

  constructor(options: GitRepositoryOptions) {
    this.identity = options.identity;
    this.exec = options.exec;
  }

  get gitCommonDir(): string {
    return this.identity.gitCommonDir;
  }

  async getRefs(): Promise<GitRefsState> {
    const remotes = await this.getRemotes();
    return computeRefsState(this.exec, remotes.remotes);
  }

  getRemotes(signal?: AbortSignal): Promise<GitRemotesState> {
    return computeRemotesState(this.exec, signal);
  }

  // -- Checkouts (worktrees) ------------------------------------------------------

  async listWorktrees(): Promise<GitWorktreesState> {
    return toWorktreeSummaries(await listGitWorktrees(this.exec), toHostAbsolutePath);
  }

  // -- Remotes and network ----------------------------------------------------------

  async addRemote(
    name: string,
    url: string,
    signal?: AbortSignal
  ): Promise<Result<void, GitCommandError>> {
    assertSafeRevision(name);
    assertSafeGitRemoteUrl(url);
    return this.commandMutation(() => this.exec.exec(['remote', 'add', name, url], { signal }));
  }

  async removeRemote(name: string, signal?: AbortSignal): Promise<Result<void, GitCommandError>> {
    assertSafeRevision(name);
    return this.commandMutation(() => this.exec.exec(['remote', 'remove', name], { signal }));
  }

  async deletePrRef(prNumber: number): Promise<Result<void, GitCommandError>> {
    return this.commandMutation(() => deleteHiddenPrRef(this.exec, prNumber));
  }

  /**
   * Freshen remote-tracking refs. Same hygiene as the workspace-registry fetches
   * (spec: git concurrency model): nothing reads FETCH_HEAD, which costs a line per
   * fetched ref on every run, and an auto-maintenance child would race the other git
   * operations running against this repository. A refspec therefore needs a
   * destination to leave a result behind.
   */
  async fetch(
    remote?: string,
    context: GitOperationContext = {},
    options: { refspec?: string; force?: boolean; noTags?: boolean } = {}
  ): Promise<Result<void, FetchError>> {
    if (remote) assertSafeRevision(remote);
    if (options.refspec) assertSafeRevision(options.refspec);
    try {
      throwIfGitOpAborted(context.signal);
      await execGitWithProgress(
        this.exec,
        [
          'fetch',
          '--progress',
          '--no-write-fetch-head',
          '--no-auto-maintenance',
          ...(options.force ? ['--force'] : []),
          ...(options.noTags ? ['--no-tags'] : []),
          ...(remote ? [remote] : []),
          ...(options.refspec ? [options.refspec] : []),
        ],
        context
      );
      return ok(undefined);
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return repositoryFailures.fetch(error, remote);
    }
  }

  /**
   * The branch the remote's HEAD points at: the local symbolic ref when
   * present and resolving to a commit, else a network `remote show` lookup. Honestly absent (`null`)
   * when neither knows it — inference over well-known candidates belongs to
   * the blessed resolver, not this primitive.
   */
  async getDefaultBranch(remote: string): Promise<string | null> {
    assertSafeRevision(remote);
    try {
      const { stdout } = await this.exec.exec(['symbolic-ref', `refs/remotes/${remote}/HEAD`]);
      const ref = stdout.trim();
      const prefix = `refs/remotes/${remote}/`;
      if (ref.startsWith(prefix)) {
        try {
          await this.exec.exec(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
          return ref.slice(prefix.length);
        } catch (error) {
          // A pruned branch can leave HEAD dangling. Quiet verification exits 1
          // for an unresolved ref; other failures must still surface.
          if (gitFailure(error).exitCode !== 1) throw error;
        }
      }
    } catch (error) {
      if (!repositoryFailures.isMissingSymbolicRef(error)) throw error;
    }

    try {
      const { stdout } = await this.exec.exec(['remote', 'show', remote]);
      const match = /HEAD branch:\s*(\S+)/.exec(stdout);
      if (match?.[1] && match[1] !== '(unknown)') return match[1];
    } catch (error) {
      if (!repositoryFailures.isRemoteUnavailable(error)) throw error;
    }

    return null;
  }

  async fetchPrForReview(
    options: FetchPrForReviewOptions,
    context: GitOperationContext = {}
  ): Promise<Result<void, FetchPrForReviewError>> {
    assertSafeGitRemoteUrl(options.headRepositoryUrl);
    try {
      assertSafeRevision(options.configuredRemote);
      if (options.isFork && options.sourceRef === undefined) {
        const forkRemote = remoteNameForRepositoryUrl(options.headRepositoryUrl);
        const remotes = await this.exec.exec(['remote'], { signal: context.signal });
        const names = remotes.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        if (names.includes(forkRemote)) {
          await this.exec.exec(['remote', 'set-url', '--', forkRemote, options.headRepositoryUrl], {
            signal: context.signal,
          });
        } else {
          await this.exec.exec(['remote', 'add', '--', forkRemote, options.headRepositoryUrl], {
            signal: context.signal,
          });
        }
        await execGitWithProgress(
          this.exec,
          [
            'fetch',
            '--progress',
            forkRemote,
            '--force',
            '--',
            `${options.headRefName}:refs/heads/${options.localBranch}`,
          ],
          context
        );
        await this.exec
          .exec(
            [
              'branch',
              `--set-upstream-to=${forkRemote}/${options.headRefName}`,
              '--',
              options.localBranch,
            ],
            { signal: context.signal }
          )
          .catch((error) => {
            if (context.signal?.aborted) throw error;
            if (!repositoryFailures.isMissingUpstream(error)) throw error;
            return { stdout: '', stderr: '' };
          });
        return ok(undefined);
      }

      const remote = options.configuredRemote;
      await execGitWithProgress(
        this.exec,
        [
          'fetch',
          '--progress',
          remote,
          '--force',
          '--',
          `${options.sourceRef ?? `refs/pull/${options.prNumber}/head`}:refs/heads/${options.localBranch}`,
        ],
        context
      );
      await this.exec
        .exec(
          [
            'branch',
            `--set-upstream-to=${remote}/${options.headRefName}`,
            '--',
            options.localBranch,
          ],
          { signal: context.signal }
        )
        .catch((error) => {
          if (context.signal?.aborted) throw error;
          if (!repositoryFailures.isMissingUpstream(error)) throw error;
          return { stdout: '', stderr: '' };
        });
      return ok(undefined);
    } catch (error) {
      if (context.signal?.aborted) throw error;
      return repositoryFailures.fetchPrForReview(error, options.prNumber);
    }
  }

  // -- Internals ----------------------------------------------------------------------

  private async commandMutation(
    run: () => Promise<unknown>
  ): Promise<Result<void, GitCommandError>> {
    try {
      await run();
      return ok(undefined);
    } catch (error) {
      return commandFailed(error);
    }
  }
}
