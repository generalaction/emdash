/**
 * Lists and parses `git worktree list --porcelain` output.
 *
 * With `-z` (Git 2.36+) Git writes each field NUL-terminated instead of
 * newline-terminated, and terminates a record with an additional empty field (a double
 * NUL). Paths are reported verbatim — never quoted — so a path containing a newline
 * survives, which the newline-delimited porcelain output cannot represent.
 *
 * Older Git rejects `-z` as an unknown switch (exit 129). {@link listGitWorktrees} then
 * retries once without it and reads the newline format with {@link parseGitWorktreeListNewline}.
 */

const FIELD_SEPARATOR = '\0';
const RECORD_TERMINATOR = '\0\0';

const LOCAL_BRANCH_PREFIX = 'refs/heads/';
const WORKTREE_PREFIX = 'worktree ';
const HEAD_PREFIX = 'HEAD ';
const BRANCH_PREFIX = 'branch ';
const LOCKED_PREFIX = 'locked ';
const PRUNABLE_PREFIX = 'prunable ';
const DETACHED_FIELD = 'detached';
const BARE_FIELD = 'bare';
const LOCKED_FIELD = 'locked';
const PRUNABLE_FIELD = 'prunable';

/** One record from `git worktree list --porcelain -z`. */
export type GitWorktreeListEntry = {
  /** The worktree path exactly as Git reported it (unquoted, unescaped). */
  path: string;
  /** Full HEAD commit OID; null when Git omitted it (bare entries). */
  head: string | null;
  /** Full branch ref (`refs/heads/...`); null for detached and bare entries. */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  /** Text after `locked`; null when the field carries no reason. */
  lockedReason: string | null;
  prunable: boolean;
  /** Text after `prunable`; null when the field carries no reason. */
  prunableReason: string | null;
};

/** Thrown for output that cannot be framed as `-z` worktree records. */
export class GitWorktreeListParseError extends Error {
  constructor(detail: string) {
    super(`Malformed \`git worktree list --porcelain -z\` output: ${detail}`);
    this.name = 'GitWorktreeListParseError';
  }
}

/**
 * Parses every worktree record, in Git's order (the main worktree first).
 *
 * Throws {@link GitWorktreeListParseError} on output that cannot be framed as records —
 * a missing final record terminator (truncated output), a field outside a record, or a
 * record that never ends — rather than trusting fields parsed from a shifted position.
 * Fields Git adds in the future are ignored, as the newline parsers ignored them.
 */
export function parseGitWorktreeList(stdout: string): GitWorktreeListEntry[] {
  if (stdout.length === 0) return [];
  if (!stdout.endsWith(RECORD_TERMINATOR)) {
    throw new GitWorktreeListParseError('the output does not end with a record terminator');
  }

  const entries: GitWorktreeListEntry[] = [];
  let current: GitWorktreeListEntry | null = null;

  // Dropping the last field terminator leaves the empty field that closes the last record.
  const fields = stdout.slice(0, -FIELD_SEPARATOR.length).split(FIELD_SEPARATOR);
  for (const field of fields) {
    if (field.length === 0) {
      if (current === null) {
        throw new GitWorktreeListParseError('found an empty field outside a worktree record');
      }
      entries.push(current);
      current = null;
      continue;
    }

    if (field.startsWith(WORKTREE_PREFIX)) {
      if (current !== null) {
        throw new GitWorktreeListParseError(
          `the record for '${fieldPreview(current.path)}' has no record terminator`
        );
      }
      const path = field.slice(WORKTREE_PREFIX.length);
      if (path.length === 0) throw new GitWorktreeListParseError('found a worktree without a path');
      current = newEntry(path);
      continue;
    }

    if (current === null) {
      throw new GitWorktreeListParseError(
        `found the field '${fieldPreview(field)}' outside a worktree record`
      );
    }

    applyField(current, field);
  }

  return entries;
}

/** Short name of a branch ref as Git reports it: `refs/heads/main` becomes `main`. */
export function shortBranchName(ref: string): string {
  return ref.startsWith(LOCAL_BRANCH_PREFIX) ? ref.slice(LOCAL_BRANCH_PREFIX.length) : ref;
}

function fieldPreview(field: string): string {
  return field.length > 120 ? `${field.slice(0, 120)}...` : field;
}

function newEntry(path: string): GitWorktreeListEntry {
  return {
    path,
    head: null,
    branch: null,
    detached: false,
    bare: false,
    locked: false,
    lockedReason: null,
    prunable: false,
    prunableReason: null,
  };
}

/** Applies one non-`worktree` field to its record; unknown fields are ignored. */
function applyField(entry: GitWorktreeListEntry, field: string): void {
  if (field.startsWith(HEAD_PREFIX)) {
    entry.head = field.slice(HEAD_PREFIX.length);
  } else if (field.startsWith(BRANCH_PREFIX)) {
    entry.branch = field.slice(BRANCH_PREFIX.length);
  } else if (field === DETACHED_FIELD) {
    entry.detached = true;
  } else if (field === BARE_FIELD) {
    entry.bare = true;
  } else if (field === LOCKED_FIELD || field.startsWith(LOCKED_PREFIX)) {
    entry.locked = true;
    const reason = field.slice(LOCKED_FIELD.length).trim();
    if (reason.length > 0) entry.lockedReason = reason;
  } else if (field === PRUNABLE_FIELD || field.startsWith(PRUNABLE_PREFIX)) {
    entry.prunable = true;
    const reason = field.slice(PRUNABLE_FIELD.length).trim();
    if (reason.length > 0) entry.prunableReason = reason;
  }
}

/**
 * Parses newline-delimited `git worktree list --porcelain` output (no `-z`), for Git
 * before 2.36. Lenient, as the pre-`-z` parsers were: a blank line or the next
 * `worktree` line ends a record, and unknown lines are ignored. Git c-quotes paths with
 * unsafe bytes in this format and cannot represent a newline in a path; paths are
 * returned as Git printed them.
 */
export function parseGitWorktreeListNewline(stdout: string): GitWorktreeListEntry[] {
  const entries: GitWorktreeListEntry[] = [];
  let current: GitWorktreeListEntry | null = null;
  const flush = () => {
    if (current !== null) entries.push(current);
    current = null;
  };

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flush();
    } else if (line.startsWith(WORKTREE_PREFIX)) {
      flush();
      const path = line.slice(WORKTREE_PREFIX.length);
      if (path.length > 0) current = newEntry(path);
    } else if (current !== null) {
      applyField(current, line);
    }
  }
  flush();
  return entries;
}

/** The part of a failed exec result that identifies Git's rejection of `-z`. */
export type GitExecFailureShape = { exitCode: number | null; stderr: string };

const GIT_USAGE_EXIT_CODE = 129;
const UNKNOWN_Z_SWITCH = /unknown (?:switch|option)\s*[`'"]?z['"]?/i;

/**
 * True when Git rejected `-z` as an unknown switch: exit 129 (usage error) and the
 * diagnostic naming `z`. Call with Git's diagnostic locale fixed to C. Any other failure
 * — a missing repository, a timeout, a different bad switch — is not a match.
 */
export function isGitWorktreeListZUnsupported(failure: GitExecFailureShape): boolean {
  return failure.exitCode === GIT_USAGE_EXIT_CODE && UNKNOWN_Z_SWITCH.test(failure.stderr);
}

/** The slice of `BoundExec` that {@link listGitWorktrees} needs. */
export type GitWorktreeListExec = {
  exec(args: string[], options?: { timeoutMs?: number }): Promise<{ stdout: string }>;
};

/**
 * Runs `git worktree list --porcelain -z` and parses it; when Git predates `-z`
 * (before 2.36), retries once without it and parses the newline format. Every other
 * failure propagates unchanged, and the retry's own failure is not retried again.
 * Malformed `-z` output throws {@link GitWorktreeListParseError}.
 */
export async function listGitWorktrees(
  exec: GitWorktreeListExec,
  options: { timeoutMs?: number } = {}
): Promise<GitWorktreeListEntry[]> {
  let result: { stdout: string };
  try {
    result = await exec.exec(['worktree', 'list', '--porcelain', '-z'], options);
  } catch (error) {
    if (!isUnsupportedZFailure(error)) throw error;
    const fallback = await exec.exec(['worktree', 'list', '--porcelain'], options);
    return parseGitWorktreeListNewline(fallback.stdout);
  }
  return parseGitWorktreeList(result.stdout);
}

function isUnsupportedZFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { exitCode, stderr } = error as { exitCode?: unknown; stderr?: unknown };
  if (typeof exitCode !== 'number' || typeof stderr !== 'string') return false;
  return isGitWorktreeListZUnsupported({ exitCode, stderr });
}
