import type { PortableRelativePath } from '#primitives/path/api';
import {
  toRefString,
  type Commit,
  type CommitFile,
  type GitLogOptions,
  type GitLogResult,
} from '#runtimes/git/api';
import {
  assertSafeRevision,
  checkoutFailures,
  GitLogParseError,
} from '#runtimes/git/node/checkout/errors';
import type { BoundExec } from '#services/exec/api';
import { parseNameStatus, parseNumstat } from './diff-parser';

// Commit messages can contain any byte except NUL, so NUL is the only safe
// delimiter. `%x00` emits a literal NUL between fields and `-z` terminates
// each record with NUL instead of a newline.
const FIELD_SEP = '\x00';
const LOG_FIELD_COUNT = 7;
// `%at` is the author date as unix epoch seconds; the wire carries epoch ms.
const LOG_FORMAT = '%H%x00%P%x00%s%x00%b%x00%an%x00%at%x00%D';

export async function getLog(exec: BoundExec, options: GitLogOptions = {}): Promise<GitLogResult> {
  const maxCount = typeof options.limit === 'number' ? Math.max(1, Math.floor(options.limit)) : 50;
  const skip = typeof options.skip === 'number' ? Math.max(0, Math.floor(options.skip)) : 0;
  const head = options.head ? toRefString(options.head) : 'HEAD';
  assertSafeRevision(head);
  if (options.base) assertSafeRevision(toRefString(options.base));
  const range = options.base ? `${toRefString(options.base)}..${head}` : head;
  const [{ stdout }, { stdout: countOutput }, remoteReachable] = await Promise.all([
    exec.exec([
      'log',
      `--max-count=${maxCount}`,
      `--skip=${skip}`,
      '--decorate=full',
      '--encoding=UTF-8',
      '--no-show-signature',
      `--format=${LOG_FORMAT}`,
      '-z',
      '--end-of-options',
      range,
      '--',
    ]),
    exec.exec(['rev-list', '--count', '--end-of-options', range, '--']),
    getRemoteReachableCommits(exec),
  ]);
  return {
    commits: parseLogRecords(stdout, remoteReachable),
    totalCount: Number.parseInt(countOutput.trim(), 10) || 0,
  };
}

export async function getCommit(exec: BoundExec, hash: string): Promise<Commit | null> {
  assertSafeRevision(hash);
  try {
    const { stdout } = await exec.exec([
      'log',
      '--max-count=1',
      '--decorate=full',
      '--encoding=UTF-8',
      '--no-show-signature',
      `--format=${LOG_FORMAT}`,
      '-z',
      '--end-of-options',
      hash,
      '--',
    ]);
    const remoteReachable = await getRemoteReachableCommits(exec);
    return parseLogRecords(stdout, remoteReachable)[0] ?? null;
  } catch (error) {
    if (!checkoutFailures.isUnknownRevision(error)) throw error;
    return null;
  }
}

export async function getCommitFiles(
  exec: BoundExec,
  hash: string,
  toPortablePath: (filePath: string) => PortableRelativePath
): Promise<CommitFile[]> {
  assertSafeRevision(hash);
  const { stdout } = await exec.exec(['cat-file', 'commit', hash]);
  const firstParent = stdout
    .split('\n\n', 1)[0]
    .split('\n')
    .find((line) => line.startsWith('parent '))
    ?.slice('parent '.length);
  const revisions = firstParent ? [firstParent, hash] : [hash];
  const [numstatRes, nameStatusRes] = await Promise.all([
    exec.exec(['diff-tree', '--root', '--no-commit-id', '--numstat', '-z', '-r', ...revisions]),
    exec.exec(['diff-tree', '--root', '--no-commit-id', '--name-status', '-z', '-r', ...revisions]),
  ]);
  const numstat = parseNumstat(numstatRes.stdout);
  const statusByPath = new Map(parseNameStatus(nameStatusRes.stdout));
  return [...numstat.entries()].map(([filePath, stat]) => ({
    path: toPortablePath(filePath),
    status: statusByPath.get(filePath) ?? 'modified',
    additions: stat.additions,
    deletions: stat.deletions,
  }));
}

export function parseLogRecords(stdout: string, remoteReachable: Set<string>): Commit[] {
  if (stdout.length === 0) return [];
  if (!stdout.endsWith(FIELD_SEP)) {
    throw new GitLogParseError('missing trailing NUL terminator');
  }
  const fields = stdout.slice(0, -FIELD_SEP.length).split(FIELD_SEP);
  if (fields.length % LOG_FIELD_COUNT !== 0) {
    throw new GitLogParseError(
      `expected fields in groups of ${LOG_FIELD_COUNT}, received ${fields.length}`
    );
  }
  const commits: Commit[] = [];
  for (let i = 0; i < fields.length; i += LOG_FIELD_COUNT) {
    const [hash, parents, subject, body, author, date, decorations] = fields.slice(
      i,
      i + LOG_FIELD_COUNT
    );
    if (!isObjectHash(hash)) {
      throw new GitLogParseError(`invalid commit hash '${hash}'`);
    }
    const parentHashes = parents ? parents.split(' ').filter(Boolean) : [];
    if (parentHashes.some((parent) => !isObjectHash(parent))) {
      throw new GitLogParseError(`invalid parent hash in commit '${hash}'`);
    }
    if (!/^-?\d+$/u.test(date)) {
      throw new GitLogParseError(`invalid author date '${date}'`);
    }
    commits.push({
      hash,
      parents: parentHashes,
      subject,
      body: body.trim(),
      author,
      date: (Number.parseInt(date, 10) || 0) * 1000,
      isPushed: remoteReachable.has(hash),
      tags: parseDecoratedTags(decorations),
    });
  }
  return commits;
}

function isObjectHash(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value);
}

/**
 * The tags in a `%D` decoration list. Git joins decorations with `, `, and a ref
 * name can contain a comma but never a space, so splitting on `, ` keeps a tag
 * such as `v1,2` whole where splitting on `,` would truncate it.
 */
export function parseDecoratedTags(decorations: string): string[] {
  return decorations
    .split(', ')
    .map((decoration) => decoration.trim())
    .filter((decoration) => decoration.startsWith('tag: '))
    .map((decoration) => decoration.slice('tag: '.length).replace(/^refs\/tags\//, ''))
    .filter(Boolean);
}

async function getRemoteReachableCommits(exec: BoundExec): Promise<Set<string>> {
  const { stdout } = await exec.exec(['rev-list', '--remotes', '--max-count=10000']);
  return new Set(
    stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  );
}
