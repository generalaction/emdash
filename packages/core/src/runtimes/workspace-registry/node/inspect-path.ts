import { promises as fs } from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '@emdash/shared/logger';
import type { EnvSource } from '#primitives/exec/api';
import { isGitDiscoveryMiss } from '#primitives/git/api';
import { createBoundExec, ExecError, type BoundExec } from '#services/exec/api';

/** What the host found at a canonical directory path (kind is host-detected, ADR 0005). */
export type PathInspection =
  | { kind: 'directory' }
  | { kind: 'repository' }
  | { kind: 'worktree'; repositoryPath: string; gitAdminName: string }
  | { kind: 'inspect-failed'; message: string };

export type PathInspector = (canonicalPath: string) => Promise<PathInspection>;

/**
 * Resolves a client-supplied path to the canonical (symlink-free) directory path the
 * registry keys uniqueness on. Null when the path does not exist or is not a directory.
 */
export async function canonicalizeWorkspacePath(inputPath: string): Promise<string | null> {
  try {
    const canonical = await fs.realpath(inputPath);
    const stat = await fs.stat(canonical);
    return stat.isDirectory() ? canonical : null;
  } catch {
    return null;
  }
}

/**
 * Detects what a directory is: the toplevel of a repository, the toplevel of a linked
 * worktree (with its admin name and owning repository path), or a plain directory —
 * including directories inside a repository that are not its toplevel.
 */
export async function inspectWorkspacePath(
  canonicalPath: string,
  env: EnvSource = async () => process.env
): Promise<PathInspection> {
  let stdout: string;
  let paths: [string, string, string] | null;
  try {
    const exec = createBoundExec({
      file: 'git',
      cwd: canonicalPath,
      env: async () => nonInteractiveEnv(await env()),
    });
    let insideWorkTree: string;
    try {
      ({ stdout: insideWorkTree } = await exec.exec(['rev-parse', '--is-inside-work-tree'], {
        timeoutMs: 10_000,
      }));
    } catch (error) {
      if (error instanceof ExecError && isGitDiscoveryMiss(error)) return { kind: 'directory' };
      throw error;
    }
    if (insideWorkTree.trim() === 'false') return { kind: 'directory' };
    if (insideWorkTree.trim() !== 'true') {
      return {
        kind: 'inspect-failed',
        message: `Unexpected git rev-parse output: ${insideWorkTree}`,
      };
    }

    ({ stdout } = await exec.exec(
      ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'],
      {
        timeoutMs: 10_000,
      }
    ));
    paths =
      parseRevParsePaths(stdout) ??
      (hasEmbeddedNewline(stdout) ? await readRevParsePathsOnePerCall(exec) : null);
  } catch (error) {
    return {
      kind: 'inspect-failed',
      message:
        error instanceof ExecError
          ? redactSecrets(error.stderr.trim()) ||
            (error.cause instanceof Error ? error.cause.message : error.message)
          : error instanceof Error
            ? error.message
            : String(error),
    };
  }

  if (!paths) {
    return { kind: 'inspect-failed', message: `Unexpected git rev-parse output: ${stdout}` };
  }
  const [toplevelRaw, gitDirRaw, commonDirRaw] = paths;

  const toplevel = await realpathSafe(path.resolve(canonicalPath, toplevelRaw));
  if (toplevel !== canonicalPath) {
    // Inside a repository but not its toplevel: tracked as a plain directory workspace.
    return { kind: 'directory' };
  }

  const gitDir = path.resolve(canonicalPath, gitDirRaw);
  const commonDir = path.resolve(canonicalPath, commonDirRaw);
  if ((await realpathSafe(gitDir)) === (await realpathSafe(commonDir))) {
    return { kind: 'repository' };
  }

  // Linked worktree: git-dir is <common>/worktrees/<adminName>; the owning repository's
  // working directory is the parent of the common .git dir.
  const commonRealpath = await realpathSafe(commonDir);
  const repositoryPath =
    path.basename(commonRealpath) === '.git' ? path.dirname(commonRealpath) : commonRealpath;
  return { kind: 'worktree', repositoryPath, gitAdminName: path.basename(gitDir) };
}

/**
 * Splits the output of `rev-parse --show-toplevel --git-dir --git-common-dir`, or
 * null when it cannot be framed. Git terminates every value with a newline, so a
 * well-formed output is exactly one non-empty line per value. Anything else may be a
 * path containing a newline; {@link hasEmbeddedNewline} decides whether the values
 * can still be recovered one call at a time.
 */
function parseRevParsePaths(stdout: string): [string, string, string] | null {
  if (!stdout.endsWith('\n')) return null;
  const values = stdout.slice(0, -1).split('\n');
  if (values.length !== 3) return null;
  if (values.some((value) => value.length === 0)) return null;
  return [values[0]!, values[1]!, values[2]!];
}

/**
 * True when a three-value rev-parse output holds more line breaks than values. Any
 * other extra stdout line also lands here and costs three more spawns before the
 * inspection fails.
 */
function hasEmbeddedNewline(stdout: string): boolean {
  return stdout.endsWith('\n') && stdout.split('\n').length - 1 > 3;
}

/**
 * Reads the same three values, one call each, for a repository path that contains a
 * newline. Git appends exactly one newline to each value, so stripping one recovers
 * the path. Null when an output cannot be framed that way either.
 */
async function readRevParsePathsOnePerCall(
  exec: BoundExec
): Promise<[string, string, string] | null> {
  const values: string[] = [];
  for (const option of ['--show-toplevel', '--git-dir', '--git-common-dir']) {
    const { stdout } = await exec.exec(['rev-parse', option], { timeoutMs: 10_000 });
    if (!stdout.endsWith('\n')) return null;
    const value = stdout.slice(0, -1);
    if (value.length === 0) return null;
    values.push(value);
  }
  return [values[0]!, values[1]!, values[2]!];
}

function nonInteractiveEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...base,
    LC_ALL: 'C',
    LANG: 'C',
    LANGUAGE: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
  };
}

/**
 * Whether a directory holds a Git directory: a bare repository, or a folder whose `.git` is
 * bare. {@link inspectWorkspacePath} calls both plain directories because they have no work
 * tree, yet worktrees can belong to them.
 */
export async function ownsGitDirectory(target: string): Promise<boolean> {
  return (await isGitDirectory(target)) || (await isGitDirectory(path.join(target, '.git')));
}

/** The layout Git itself requires of a Git directory. */
async function isGitDirectory(target: string): Promise<boolean> {
  const hasHead = await fs.lstat(path.join(target, 'HEAD')).then(
    () => true,
    () => false
  );
  return (
    hasHead &&
    (await isDirectory(path.join(target, 'objects'))) &&
    (await isDirectory(path.join(target, 'refs')))
  );
}

export async function realpathSafe(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return target;
  }
}

export async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}
