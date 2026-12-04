import type { PortableRelativePath } from '#primitives/path/api';
import {
  toRangeString,
  toRefString,
  type DiffTarget,
  type GitChange,
  type MergeBaseRange,
} from '#runtimes/git/api';
import { assertSafeRevision, checkoutFailures } from '#runtimes/git/node/checkout/errors';
import { type BoundExec } from '#services/exec/api';
import { parseNameStatus, parseNumstat } from './diff-parser';

export function resolveDiffTarget(base: DiffTarget): { cached: boolean; ref?: string } {
  if ('base' in base) return { cached: false, ref: toRangeString(base) };
  if (base.kind === 'staged') return { cached: true, ref: '--cached' };
  if (base.kind === 'unstaged') return { cached: false };
  if (base.kind === 'head') return { cached: false, ref: 'HEAD' };
  return { cached: false, ref: toRefString(base) };
}

export async function getChangedFiles(
  exec: BoundExec,
  base: DiffTarget,
  toPortablePath: (filePath: string) => PortableRelativePath
): Promise<GitChange[]> {
  if ('base' in base) {
    assertSafeRevision(toRefString(base.base));
    assertSafeRevision(toRefString(base.head));
  } else if (base.kind !== 'head' && base.kind !== 'staged' && base.kind !== 'unstaged') {
    assertSafeRevision(toRefString(base));
  }
  const resolved = resolveDiffTarget(base);
  if (resolved.ref && resolved.ref !== '--cached') assertSafeRevision(resolved.ref);
  const targetArgs = resolved.cached ? ['--cached'] : resolved.ref ? [resolved.ref] : [];
  const diffArgs = ['diff', '--numstat', '-z', ...targetArgs];
  const nameArgs = ['diff', '--name-status', '-z', ...targetArgs];

  let numstatResult: Awaited<ReturnType<BoundExec['exec']>>;
  let nameStatusResult: Awaited<ReturnType<BoundExec['exec']>>;
  try {
    [numstatResult, nameStatusResult] = await Promise.all([
      exec.exec(diffArgs),
      exec.exec(nameArgs),
    ]);
  } catch (error) {
    if ('kind' in base && base.kind === 'head' && checkoutFailures.isUnbornHead(error)) return [];
    throw error;
  }
  const numstat = parseNumstat(numstatResult.stdout);
  const changes: GitChange[] = [];

  for (const [filePath, status] of parseNameStatus(nameStatusResult.stdout)) {
    const stat = numstat.get(filePath);
    changes.push({
      path: toPortablePath(filePath),
      status,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
    });
  }

  return changes;
}

/** The commit a merge-base range's diff starts from: `git merge-base <base> <head>`. */
export async function getMergeBase(exec: BoundExec, range: MergeBaseRange): Promise<string> {
  const base = toRefString(range.base);
  const head = toRefString(range.head);
  assertSafeRevision(base);
  assertSafeRevision(head);
  const { stdout } = await exec.exec(['merge-base', base, head]);
  return stdout.trim();
}
