import type { Err } from '@emdash/shared';
import { redactSecrets } from '@emdash/shared/logger';
import type { PortableRelativePath } from '#primitives/path/api';
import { gitErr, type CommitError, type GitCommandError, type PullError } from '#runtimes/git/api';
import {
  commandFailed,
  commandFailure,
  gitFailure,
  isAuthFailed,
  isAuthRequired,
  isNetworkFailure,
} from '#runtimes/git/node/exec/errors';

export class InvalidCheckoutPathError extends Error {
  override readonly name = 'InvalidCheckoutPathError';

  constructor(readonly filePath: string) {
    super(`Path is outside checkout: ${filePath}`);
  }
}

export class GitLogParseError extends Error {
  override readonly name = 'GitLogParseError';

  constructor(message: string) {
    super(`Invalid git log output: ${message}`);
  }
}

export class GitRevisionValidationError extends Error {
  override readonly name = 'GitRevisionValidationError';

  constructor(readonly revision: string) {
    super(`Invalid git revision: unsafe revision '${revision}'`);
  }
}

export class GitRemoteUrlValidationError extends Error {
  override readonly name = 'GitRemoteUrlValidationError';
  /** The rejected URL with secrets redacted, as in Git failures; the message becomes a Wire error. */
  readonly url: string;

  constructor(url: string) {
    const redacted = redactSecrets(url);
    super(`Invalid git remote URL: unsafe URL '${redacted}'`);
    this.url = redacted;
  }
}

export function assertSafeRevision(value: string): void {
  if (value.length === 0 || value.startsWith('-')) {
    throw new GitRevisionValidationError(value);
  }
}

export function assertSafeGitRemoteUrl(value: string): void {
  if (value.length === 0 || value.startsWith('-')) {
    throw new GitRemoteUrlValidationError(value);
  }
}

/**
 * The diagnostics Git prints when a pull stops on conflicts, anchored to the start of a line: Git
 * also echoes branch names, remote URLs, paths and commit subjects that may mention a conflict.
 */
const CONFLICT_DIAGNOSTIC =
  /^(?:CONFLICT \(|Automatic merge failed; fix conflicts|hint: Resolve all conflicts manually|error: Pulling is not possible because you have unmerged files|fatal: Exiting because of an unresolved conflict)/m;

export const checkoutFailures = {
  command(error: unknown): Err<GitCommandError> {
    if (error instanceof InvalidCheckoutPathError) {
      return gitErr.commandFailed(error.message);
    }
    if (error instanceof GitRevisionValidationError) {
      return gitErr.commandFailed(error.message);
    }
    return commandFailed(error);
  },

  commit(error: unknown): Err<CommitError> {
    const failure = gitFailure(error);
    const message = failure.message.toLowerCase();
    if (message.includes('nothing to commit')) return gitErr.nothingToCommit(failure.message);
    if (message.includes('empty commit message')) return gitErr.emptyMessage(failure.message);
    if (message.includes('hook')) return gitErr.hookFailed(failure.message);
    return commandFailure(failure);
  },

  pull(error: unknown, conflictedFiles?: PortableRelativePath[]): Err<PullError> {
    const failure = gitFailure(error);
    const message = failure.message.toLowerCase();
    // Git names the conflicts on stdout; stderr then holds only fetch progress and advice.
    const conflict = [failure.stdout, failure.message].find((output) =>
      CONFLICT_DIAGNOSTIC.test(output)
    );
    if (conflict !== undefined) return gitErr.conflict(conflict.trim(), conflictedFiles);
    if (
      message.includes('there is no tracking information') ||
      message.includes('no tracking information') ||
      message.includes('has no upstream branch') ||
      message.includes('no upstream configured')
    ) {
      return gitErr.noUpstream(failure.message);
    }
    if (
      message.includes('need to specify how to reconcile') ||
      message.includes('you have divergent branches')
    ) {
      return gitErr.diverged(failure.message);
    }
    if (isAuthRequired(failure)) return gitErr.authRequired(failure.message);
    if (isAuthFailed(failure)) return gitErr.authFailed(failure.message);
    if (isNetworkFailure(failure)) return gitErr.networkError(failure.message);
    return commandFailure(failure);
  },

  isUnbornHead(error: unknown): boolean {
    const message = gitFailure(error).message.toLowerCase();
    return (
      message.includes("ambiguous argument 'head'") ||
      message.includes('unknown revision') ||
      message.includes('needed a single revision') ||
      message.includes('does not have any commits yet') ||
      /not a valid object name head$/m.test(message)
    );
  },

  isDetachedHead(error: unknown): boolean {
    const failure = gitFailure(error);
    return (
      failure.exitCode === 128 &&
      failure.message.toLowerCase().includes('ref head is not a symbolic ref')
    );
  },

  isUnknownRevision(error: unknown): boolean {
    const failure = gitFailure(error);
    if (failure.exitCode !== 128) return false;
    const message = failure.message.toLowerCase();
    return (
      message.includes('ambiguous argument') ||
      message.includes('unknown revision') ||
      message.includes('bad object') ||
      message.includes('not a valid object name')
    );
  },

  isPathNotMatched(error: unknown): boolean {
    return /did not match any file(?:s|\(s\))/u.test(gitFailure(error).message);
  },

  isUnmergedPath(error: unknown): boolean {
    return /path '.*' is unmerged/u.test(gitFailure(error).message);
  },

  isMissingIndexEntry(error: unknown): boolean {
    const failure = gitFailure(error);
    return (
      failure.exitCode === 128 &&
      failure.message.toLowerCase().includes('does not exist (neither on disk nor in the index)')
    );
  },
} as const;
