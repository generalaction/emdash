import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import path from 'node:path';
import { systemClock, type Clock } from '@emdash/shared/scheduling';
import type { RegistryGitContext } from './git-context';
import { matchPreservePatterns, topLevelEntries, type PreservedEntries } from './preserve-patterns';

/** How long a cancelled `cp` gets to exit after SIGTERM before it is killed. */
export const CP_KILL_GRACE_MS = 2_000;

/**
 * Every operation that writes under the worktree, as a seam: tests inject recording fakes.
 * Each returns only once its write has finished (a `cp` child has exited).
 */
export type CopyWriteOps = {
  mkdir(target: string): Promise<unknown>;
  rm(target: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  symlink(target: string, at: string, kind: 'dir' | 'file' | 'junction'): Promise<void>;
  /** The copy-on-write tier (`cp` child process). */
  cloneTree(source: string, destination: string, signal?: AbortSignal): Promise<void>;
  /** The plain in-process tier (`fs.cp`), stopping at the next entry once `signal` fires. */
  copyTree(source: string, destination: string, signal?: AbortSignal): Promise<void>;
};

export type CopyArtifactsInput = {
  /** The owning runtime's git context — copy subprocesses take its budget slots. */
  git: RegistryGitContext;
  repositoryPath: string;
  worktreePath: string;
  /** The deliberate selection: gitignored files that ride into the new worktree. */
  preservePatterns: readonly string[];
  /** Aborted when the worktree is about to be removed: no write starts after it fires. */
  signal?: AbortSignal;
  /** Drives the grace period before a cancelled `cp` is killed. */
  clock?: Clock;
  ops?: CopyWriteOps;
};

export type CopyArtifactsOutcome =
  | {
      status: 'succeeded';
      /** 'cow' when every entry cloned on the fast tier; 'copy' when any fell back. */
      engine: 'cow' | 'copy' | 'none';
      /** Matched top-level entries materialized (a preserved directory counts as one). */
      entries: number;
      warnings: string[];
    }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; message: string };

/** Staging suffix for entry-level rename idempotency; replays clean and redo these. */
const STAGING_SUFFIX = '.emdash-clone-tmp';

/**
 * The copy-artifacts background step: materializes exactly the gitignored entries the
 * project names in `preservePatterns` into a freshly created worktree. Each pattern
 * resolves with `fs.glob` against the source checkout — cost scales with the matched
 * set; enumerating the full ignored set wholesale is the named anti-pattern (spec:
 * preserved-artifact copy). Matches pass containment validation and a batch
 * `git check-ignore` filter so tracked files already materialized by the checkout are
 * never overwritten. Copying is per-entry CoW with plain-copy fallback, staged and
 * renamed so crash-replay is idempotent; symlinks are cloned as symlinks.
 */
export async function executeCopyArtifacts(
  input: CopyArtifactsInput
): Promise<CopyArtifactsOutcome> {
  if (input.preservePatterns.length === 0) {
    return { status: 'skipped', reason: 'No preservePatterns configured' };
  }

  let preserved: PreservedEntries;
  try {
    preserved = await matchPreservePatterns(input.repositoryPath, input.preservePatterns);
  } catch (error) {
    return { status: 'failed', message: `Could not resolve preserve patterns: ${message(error)}` };
  }
  const warnings = preserved.unsafePatterns.map(
    (pattern) => `Skipped unsafe preserve pattern "${pattern}"`
  );
  const candidates = preserved.entries;

  let accepted: string[];
  try {
    const filtered = await filterIgnored(input.git, input.repositoryPath, candidates);
    warnings.push(...filtered.warnings);
    accepted = topLevelEntries(filtered.entries);
  } catch (error) {
    return { status: 'failed', message: `Could not filter preserved matches: ${message(error)}` };
  }

  // Every read and write below goes through these resolved roots (see `resolvedInside`).
  let roots: CheckoutRoots;
  try {
    roots = {
      source: await realpath(input.repositoryPath),
      destination: await realpath(input.worktreePath),
    };
  } catch (error) {
    return { status: 'failed', message: `Could not resolve the checkouts: ${message(error)}` };
  }

  const context: CopyContext = {
    roots,
    signal: input.signal,
    ops: input.ops ?? nodeCopyWriteOps(input.clock ?? systemClock),
  };
  let engine: 'cow' | 'copy' | 'none' = 'none';
  let entries = 0;
  const errors: Array<{ entry: string; message: string }> = [];
  for (const entry of accepted) {
    const destination = path.resolve(input.worktreePath, entry);
    if (!isContainedBy(input.worktreePath, destination)) {
      warnings.push(`Skipped unsafe preserve destination "${entry}"`);
      continue;
    }
    // Each entry's copy subprocess takes a background-tier budget slot (spec: the
    // budget governs artifact-copy processes too).
    const outcome = await input.git.schedule.run(
      { tier: 'background', repository: input.repositoryPath },
      () => cloneEntry(context, entry)
    );
    if (input.signal?.aborted) return { status: 'failed', message: 'Cancelled' };
    if (outcome.status === 'outside-checkout') {
      warnings.push(`Skipped preserved entry "${entry}": its path leaves the checkout`);
      continue;
    }
    if (outcome.status === 'failed-terminally') {
      errors.push({ entry, message: outcome.message });
      continue;
    }
    entries += 1;
    if (outcome.status === 'cloned-cow') {
      engine = engine === 'copy' ? 'copy' : 'cow';
    } else if (outcome.status === 'cloned-copy') {
      engine = 'copy';
    }
  }

  if (errors.length > 0) {
    return {
      status: 'failed',
      message:
        `Could not copy ${errors.length} preserved ${errors.length === 1 ? 'entry' : 'entries'} ` +
        `(first: ${errors[0]!.entry}: ${errors[0]!.message}).`,
    };
  }
  return { status: 'succeeded', engine, entries, warnings };
}

/**
 * Batch `git check-ignore --stdin -z`: keeps only matches git reports as ignored, so
 * a careless glob can never clobber tracked (or merely untracked) files the checkout
 * owns. Exit code 1 means "nothing ignored" and is not an error.
 */
async function filterIgnored(
  git: RegistryGitContext,
  repositoryPath: string,
  candidates: string[]
): Promise<{ entries: string[]; warnings: string[] }> {
  if (candidates.length === 0) return { entries: [], warnings: [] };
  const eligible = await filterUnsafeCandidates(repositoryPath, candidates);
  if (eligible.entries.length === 0) return eligible;
  // spawn bypasses the exec-level budget wrapping; take the slot around it here.
  const ignored = await git.schedule.run(
    { tier: 'background', repository: repositoryPath },
    async () => {
      const child = await git.exec(repositoryPath).spawn(['check-ignore', '--stdin', '-z']);
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
      // Git may exit while the candidate list is still being written. EPIPE is
      // represented by the process exit status below, rather than becoming an
      // uncaught error on the registry worker.
      child.stdin.on('error', () => undefined);
      child.stdin.end(eligible.entries.join('\0') + '\0');
      const exitCode = await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code: number | null) => resolve(code ?? -1));
      });
      if (exitCode !== 0 && exitCode !== 1) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        throw new Error(
          `git check-ignore exited with ${exitCode}${stderr.length > 0 ? `: ${stderr}` : ''}`
        );
      }
      return new Set(Buffer.concat(stdoutChunks).toString('utf8').split('\0').filter(Boolean));
    }
  );
  return {
    entries: eligible.entries.filter((candidate) => ignored.has(candidate)),
    warnings: eligible.warnings,
  };
}

async function filterUnsafeCandidates(
  repositoryPath: string,
  candidates: string[]
): Promise<{ entries: string[]; warnings: string[] }> {
  const entries: string[] = [];
  const warnings: string[] = [];
  const pathInfo = new Map<string, Awaited<ReturnType<typeof lstat>> | null>();
  const gitEntries = new Map<string, boolean | null>();
  for (const candidate of candidates) {
    const parts = candidate.split('/').filter(Boolean);
    let current = repositoryPath;
    let reason: string | undefined;
    for (let index = 0; index < parts.length; index += 1) {
      current = path.join(current, parts[index]!);
      const isFinal = index === parts.length - 1;
      let info: Awaited<ReturnType<typeof lstat>> | null;
      if (pathInfo.has(current)) {
        info = pathInfo.get(current)!;
      } else {
        try {
          info = await lstat(current);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') info = null;
          else {
            // Keep the candidate so its copy reports the unreadable path while other
            // preserve matches continue through the per-entry failure handling.
            info = null;
          }
        }
        pathInfo.set(current, info);
      }
      if (info === null) break;
      if (!isFinal && info.isSymbolicLink()) {
        reason = `behind symlinked directory "${current}"`;
        break;
      }
      let gitEntry = gitEntries.get(current);
      if (gitEntry === undefined && !gitEntries.has(current)) {
        gitEntry = info.isDirectory() ? await hasGitEntry(current) : false;
        gitEntries.set(current, gitEntry);
      }
      if (!isFinal && info.isDirectory() && gitEntry === true) {
        reason = `inside submodule "${current}"`;
        break;
      }
    }
    if (reason) {
      warnings.push(`Skipped preserved entry "${candidate}" ${reason}`);
    } else {
      // An unreadable path remains eligible. cloneEntry will record its failure,
      // while readable entries in the same preserve batch are still copied.
      entries.push(candidate);
    }
  }
  return { entries, warnings };
}

async function hasGitEntry(directory: string): Promise<boolean | null> {
  try {
    await lstat(path.join(directory, '.git'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return null;
  }
}

type CheckoutRoots = { source: string; destination: string };

type CopyContext = { roots: CheckoutRoots; signal?: AbortSignal; ops: CopyWriteOps };

type CloneEntryOutcome =
  | { status: 'cloned-cow' | 'cloned-copy' | 'existing' | 'outside-checkout' }
  | { status: 'failed-terminally'; message: string };

/**
 * Clones one preserved entry with staged-rename idempotency: an existing destination
 * is trusted (a completed rename is atomic), stale staging is deleted, the best engine
 * is attempted first and a plain copy retried once on any failure.
 */
async function cloneEntry(context: CopyContext, entry: string): Promise<CloneEntryOutcome> {
  const { roots, signal, ops } = context;
  const parent = path.dirname(entry);
  let source: string;
  let destination: string;
  let parentIdentity: { dev: number; ino: number };
  try {
    const sourceParent = await resolvedInside(roots.source, path.join(roots.source, parent));
    source = path.join(sourceParent, path.basename(entry));
    destination = path.join(
      await ensureParent(roots.destination, parent, ops, signal),
      path.basename(entry)
    );
    parentIdentity = await lstat(path.dirname(destination));
  } catch (error) {
    if (error instanceof OutsideCheckoutError) return { status: 'outside-checkout' };
    return { status: 'failed-terminally', message: message(error) };
  }
  const staging = destination + STAGING_SUFFIX;
  // Before each write: the parent still resolves to the same directory inside the worktree.
  const ready = async () => {
    if (
      (await ensureParent(roots.destination, parent, ops, signal)) !== path.dirname(destination)
    ) {
      throw new OutsideCheckoutError();
    }
  };

  // Every removal of the staging entry: through the parent resolved above, pinned (see
  // `pinnedDirectory`); a parent that is no longer that directory is left alone.
  const removeStaging = async () => {
    const pinned = await pinnedDirectory(path.dirname(destination), parentIdentity);
    if (pinned === null) throw new OutsideCheckoutError();
    try {
      await ops.rm(path.join(pinned.path, path.basename(staging)));
    } finally {
      await pinned.close();
    }
  };
  const discardStaging = () => removeStaging().catch(() => undefined);

  if (await exists(destination)) return { status: 'existing' };
  try {
    await ready();
    await removeStaging();
  } catch (error) {
    return { status: 'failed-terminally', message: message(error) };
  }

  let sourceStat: Awaited<ReturnType<typeof lstat>>;
  try {
    sourceStat = await lstat(source);
  } catch (error) {
    return { status: 'failed-terminally', message: message(error) };
  }
  if (sourceStat.isSymbolicLink()) {
    try {
      await ready();
      await cloneSymbolicLink(source, staging, ops);
      await ready();
      await ops.rename(staging, destination);
      return { status: 'cloned-copy' };
    } catch (error) {
      await discardStaging();
      if (await exists(destination)) return { status: 'existing' };
      return { status: 'failed-terminally', message: linkCopyErrorMessage(error) };
    }
  }

  let tier: 'cow' | 'copy' = 'cow';
  try {
    await ready();
    await ops.cloneTree(source, staging, signal);
  } catch {
    // Attempt-and-fallback (EXDEV/ENOTSUP-class failures included): delete the partial
    // destination and retry once as a plain copy.
    tier = 'copy';
    try {
      await ready();
      await removeStaging();
      await ready();
      await ops.copyTree(source, staging, signal);
    } catch (error) {
      await discardStaging();
      return { status: 'failed-terminally', message: message(error) };
    }
  }

  try {
    await ready();
    await ops.rename(staging, destination);
  } catch (error) {
    await discardStaging();
    // A concurrent replay may have landed the entry; that is success, not failure.
    return (await exists(destination))
      ? { status: 'existing' }
      : { status: 'failed-terminally', message: message(error) };
  }
  return { status: tier === 'cow' ? 'cloned-cow' : 'cloned-copy' };
}

/**
 * Links are recreated as links and their target text is preserved verbatim. This
 * intentionally allows external and broken targets without ever reading or
 * dereferencing them. On Windows, absolute directory reparse points are recreated
 * as junctions (which standard users may create); relative directory links remain
 * true symlinks so their target does not get rebound to the source checkout.
 */
async function cloneSymbolicLink(
  source: string,
  destination: string,
  ops: CopyWriteOps
): Promise<void> {
  const target = await readlink(source);
  const targetStat = await stat(source).catch(() => null);
  const targetKind = targetStat?.isDirectory() ? 'dir' : 'file';
  const linkKind =
    process.platform === 'win32' && targetKind === 'dir' && path.isAbsolute(target)
      ? 'junction'
      : targetKind;
  await ops.symlink(target, destination, linkKind);
}

function linkCopyErrorMessage(error: unknown): string {
  if (process.platform === 'win32' && errnoCode(error) === 'EPERM') {
    return (
      'Windows refused to recreate the preserved symbolic link. Enable Developer Mode or run ' +
      'with permission to create symbolic links; the link target was not dereferenced.'
    );
  }
  return `Could not recreate symbolic link without dereferencing it: ${message(error)}`;
}

/** The real write operations: `cp` for the copy-on-write tier, `fs` for the rest. */
export function nodeCopyWriteOps(clock: Clock): CopyWriteOps {
  return {
    mkdir: (target) => mkdir(target),
    rm: (target) => rm(target, { recursive: true, force: true }),
    rename,
    symlink,
    cloneTree: (source, destination, signal) => cowClone(source, destination, clock, signal),
    // fs.cp is the portable plain tier (files and directories); symlinks copy as links.
    // The filter runs before each entry, so a cancellation stops the copy there.
    copyTree: (source, destination, signal) =>
      cp(source, destination, {
        recursive: true,
        verbatimSymlinks: true,
        filter: () => !signal?.aborted,
      }),
  };
}

/**
 * The best-tier clone: `cp -c` (per-file clonefile) on macOS, `cp -a --reflink=auto`
 * on Linux — the flag already degrades reflink→copy on ext4, so a failure here is a
 * real error. With `-R`, symlinks are not followed (`-P` is the BSD default; GNU `-a`
 * implies `-d`). No native code (spec: Node/libuv cannot issue clonefile on Darwin).
 * Cancellation sends SIGTERM, then SIGKILL after `CP_KILL_GRACE_MS`; either way this
 * settles only once the child has exited, so no write of it outlives the call.
 */
async function cowClone(
  source: string,
  destination: string,
  clock: Clock,
  signal?: AbortSignal
): Promise<void> {
  // Note: modern macOS `cp -c` silently falls back to a plain copy on non-APFS
  // volumes, so the reported 'cow' tier is best-effort on macOS.
  const flags =
    process.platform === 'darwin'
      ? ['-c', '-R', '-P']
      : process.platform === 'linux'
        ? ['-a', '--reflink=auto']
        : null;
  if (flags === null) throw new Error(`No copy-on-write tier on ${process.platform}`);
  signal?.throwIfAborted();
  // Signalled by pid alone: `cp` copies in-process and starts no descendants (traced on Linux).
  const child = spawn('cp', [...flags, '--', source, destination], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  // Settles only on `close`; an `error` fails the clone only when the process never started
  // (a failed kill of a running child must not end the wait). Listened for from the start.
  const closed = new Promise<[number | null, string | null]>((resolve, reject) => {
    child.once('close', (code: number | null, killedBy: string | null) =>
      resolve([code, killedBy])
    );
    child.on('error', (error) => {
      if (child.pid === undefined) reject(error);
    });
  });
  // Awaited below; marked handled now so nothing thrown before that can orphan a rejection.
  closed.catch(() => undefined);
  let stderr = '';
  // Absent when the process could not be started (EMFILE and the like): `closed` rejects.
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < 4_096) stderr += chunk.toString('utf8');
  });
  let killTimer: { dispose(): void } | undefined;
  const stop = () => {
    child.kill('SIGTERM');
    killTimer = clock.schedule(CP_KILL_GRACE_MS, () => child.kill('SIGKILL'));
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const [code, killedBy] = await closed;
    signal?.throwIfAborted();
    if (code !== 0) throw new Error(`cp exited with ${code ?? killedBy}: ${stderr.trim()}`);
  } finally {
    signal?.removeEventListener('abort', stop);
    killTimer?.dispose();
  }
}

/**
 * Runs immediately before each write and returns the real path of the entry's parent: makes
 * `relative` exist below the (real) `root` one level at a time, resolving each level before
 * the next is created, and never creates `root` itself (a worktree removed under a running
 * copy stays removed). A level that resolves outside `root` (a symlink out, a loop, a
 * dangling link) refuses the entry; a cancelled copy stops before the write starts.
 */
async function ensureParent(
  root: string,
  relative: string,
  ops: CopyWriteOps,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();
  if ((await realpath(root)) !== root) throw new OutsideCheckoutError();
  let current = root;
  for (const part of relative.split(/[\\/]/).filter((name) => name !== '' && name !== '.')) {
    const next = path.join(current, part);
    await ops.mkdir(next).catch((error: unknown) => {
      if (errnoCode(error) !== 'EEXIST') throw error;
    });
    current = await resolvedInside(root, next);
  }
  signal?.throwIfAborted();
  return current;
}

/**
 * Opens `directory` without following a final link and returns a path that names that open
 * directory, or null when it is not the directory `identity` was taken from. On Linux the path
 * goes through `/proc/self/fd`, so later changes to the components of `directory` cannot
 * redirect it; elsewhere it is `directory` itself, checked just before use.
 */
async function pinnedDirectory(
  directory: string,
  identity: { dev: number; ino: number }
): Promise<{ path: string; close(): Promise<void> } | null> {
  if (process.platform === 'win32') {
    const now = await lstat(directory).catch(() => null);
    return now?.dev === identity.dev && now.ino === identity.ino
      ? { path: directory, close: async () => undefined }
      : null;
  }
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const handle = await open(directory, flags).catch(() => null);
  if (handle === null) return null;
  const opened = await handle.stat().catch(() => null);
  if (opened?.dev !== identity.dev || opened.ino !== identity.ino) {
    await handle.close();
    return null;
  }
  const pinned = process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : directory;
  return { path: pinned, close: () => handle.close() };
}

/** A path of the entry resolves outside the checkout it must stay in. */
class OutsideCheckoutError extends Error {
  constructor() {
    super('The path leaves the checkout');
  }
}

/** The real path of `target`; refused unless it resolves (no loop or dangling link) inside `root`. */
async function resolvedInside(root: string, target: string): Promise<string> {
  const real = await realpath(target).catch(() => null);
  if (real === null || !isContainedBy(root, real)) throw new OutsideCheckoutError();
  return real;
}

function isContainedBy(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}
