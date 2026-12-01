/**
 * Lists and parses `git worktree list --porcelain` output.
 *
 * With `-z` (Git 2.36+) Git writes each field NUL-terminated instead of
 * newline-terminated, and terminates a record with an additional empty field (a double
 * NUL). Git never quotes a worktree path in porcelain output, so with `-z` a path that
 * contains a newline survives; the newline-delimited output cannot represent it.
 *
 * Older Git rejects `-z` as an unknown switch (exit 129). {@link listGitWorktrees} then
 * reads the newline format with {@link parseGitWorktreeListNewline}, and remembers the
 * rejection so later listings skip the failing spawn.
 */

/** One record from `git worktree list --porcelain`. */
export type GitWorktreeListEntry = {
  /** The worktree path exactly as Git reported it. */
  path: string;
  /** Full HEAD commit OID; null when Git omitted it (bare entries). */
  head: string | null;
  /** Full branch ref (`refs/heads/...`); null for detached and bare entries. */
  branch: string | null;
  detached: boolean;
  locked: boolean;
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
  if (!stdout.endsWith('\0\0')) {
    throw new GitWorktreeListParseError('the output does not end with a record terminator');
  }

  const entries: GitWorktreeListEntry[] = [];
  let current: GitWorktreeListEntry | null = null;

  // Dropping the last field terminator leaves the empty field that closes the last record.
  for (const field of stdout.slice(0, -1).split('\0')) {
    if (field.length === 0) {
      if (current === null) {
        throw new GitWorktreeListParseError('found an empty field outside a worktree record');
      }
      entries.push(current);
      current = null;
    } else if (field.startsWith('worktree ')) {
      if (current !== null) {
        throw new GitWorktreeListParseError(
          `the record for '${preview(current.path)}' has no record terminator`
        );
      }
      const path = field.slice('worktree '.length);
      if (path.length === 0) throw new GitWorktreeListParseError('found a worktree without a path');
      current = newEntry(path);
    } else if (current === null) {
      throw new GitWorktreeListParseError(
        `found the field '${preview(field)}' outside a worktree record`
      );
    } else {
      applyField(current, field);
    }
  }

  return entries;
}

/** Short name of a branch ref as Git reports it: `refs/heads/main` becomes `main`. */
export function shortBranchName(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

function preview(field: string): string {
  return field.length > 120 ? `${field.slice(0, 120)}...` : field;
}

function newEntry(path: string): GitWorktreeListEntry {
  return {
    path,
    head: null,
    branch: null,
    detached: false,
    locked: false,
    prunable: false,
    prunableReason: null,
  };
}

/** Applies one non-`worktree` field to its record; unknown fields are ignored. */
function applyField(entry: GitWorktreeListEntry, field: string): void {
  if (field.startsWith('HEAD ')) {
    entry.head = field.slice('HEAD '.length);
  } else if (field.startsWith('branch ')) {
    entry.branch = field.slice('branch '.length);
  } else if (field === 'detached') {
    entry.detached = true;
  } else if (field === 'locked' || field.startsWith('locked ')) {
    entry.locked = true;
  } else if (field === 'prunable' || field.startsWith('prunable ')) {
    entry.prunable = true;
    const reason = field.slice('prunable'.length).trim();
    if (reason.length > 0) entry.prunableReason = reason;
  }
}

/**
 * Parses newline-delimited `git worktree list --porcelain` output (no `-z`), for Git
 * before 2.36. Lenient, as the pre-`-z` parsers were: a blank line or the next
 * `worktree` line ends a record, and unknown lines are ignored. Git prints paths
 * verbatim here, so a path containing a newline cannot be framed and is split.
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
    } else if (line.startsWith('worktree ')) {
      flush();
      const path = line.slice('worktree '.length);
      if (path.length > 0) current = newEntry(path);
    } else if (current !== null) {
      applyField(current, line);
    }
  }
  flush();
  return entries;
}

/** The slice of `BoundExec` that {@link listGitWorktrees} needs. */
export type GitWorktreeListExec = {
  /** The git binary; identifies which installation rejected `-z`. */
  readonly file: string;
  exec(args: string[], options?: { timeoutMs?: number }): Promise<{ stdout: string }>;
};

/** Git binaries known to reject `-z`. Execs are short-lived, so the binary is the key. */
const zUnsupported = new Set<string>();

/**
 * Runs `git worktree list --porcelain -z` and parses it. When Git predates `-z`
 * (before 2.36) it reads the newline format instead, and later calls on the same git
 * binary go straight there. Every other failure propagates unchanged, and malformed `-z`
 * output throws {@link GitWorktreeListParseError}.
 */
export async function listGitWorktrees(
  exec: GitWorktreeListExec,
  options: { timeoutMs?: number } = {}
): Promise<GitWorktreeListEntry[]> {
  if (!zUnsupported.has(exec.file)) {
    try {
      return parseGitWorktreeList(
        (await exec.exec(['worktree', 'list', '--porcelain', '-z'], options)).stdout
      );
    } catch (error) {
      if (!rejectedZ(error)) throw error;
      zUnsupported.add(exec.file);
    }
  }
  const fallback = await exec.exec(['worktree', 'list', '--porcelain'], options);
  return parseGitWorktreeListNewline(fallback.stdout);
}

/** Exit 129 (usage error) with the diagnostic naming `z`; Git runs with `LC_ALL=C`. */
function rejectedZ(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { exitCode, stderr } = error as { exitCode?: unknown; stderr?: unknown };
  return (
    exitCode === 129 &&
    typeof stderr === 'string' &&
    /unknown (?:switch|option)\s*[`'"]?z['"]?/i.test(stderr)
  );
}
