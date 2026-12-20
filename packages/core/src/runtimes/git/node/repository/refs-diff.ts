import type {
  GitBranch,
  GitRefsState,
  GitRemote,
  GitRemoteHead,
  GitTag,
  LocalBranch,
} from '#runtimes/git/api';

export const MAX_REFS_DIFF_PATCHES = 64;

type RefsListField = 'branches' | 'tags' | 'remoteHeads';

type ListPatch<F extends RefsListField, T> =
  | { readonly op: 'add' | 'replace'; readonly path: readonly [F, number]; readonly value: T }
  | { readonly op: 'remove'; readonly path: readonly [F, number] };

export type RefsPatch =
  | ListPatch<'branches', GitBranch>
  | ListPatch<'tags', GitTag>
  | ListPatch<'remoteHeads', GitRemoteHead>;

/**
 * Computes a bounded sequence of complete-row array patches transforming `prev` into `next`.
 *
 * Returns `[]` when both sorted states are equal, up to `maxPatches` row patches across
 * `branches`, `tags`, and `remoteHeads` when both sides are strictly ordered with unique keys,
 * or `null` whenever either side is unordered, has duplicate keys, or exceeds `maxPatches`.
 */
export function computeBoundedRefsPatches(
  prev: GitRefsState,
  next: GitRefsState,
  maxPatches = MAX_REFS_DIFF_PATCHES
): RefsPatch[] | null {
  if (maxPatches < 0) return null;
  if (prev === next) return [];
  const patches: RefsPatch[] = [];
  const remaining = (): number => maxPatches - patches.length;
  const push = (patch: RefsPatch): boolean => {
    if (patches.length >= maxPatches) return false;
    patches.push(patch);
    return true;
  };
  if (
    !diffSortedList(
      prev.branches,
      next.branches,
      'branches',
      branchKey,
      sameBranch,
      remaining,
      push
    ) ||
    !diffSortedList(prev.tags, next.tags, 'tags', tagKey, sameTag, remaining, push) ||
    !diffSortedList(
      prev.remoteHeads,
      next.remoteHeads,
      'remoteHeads',
      remoteHeadKey,
      sameRemoteHead,
      remaining,
      push
    )
  ) {
    return null;
  }
  return patches;
}

function diffSortedList<F extends RefsListField, T>(
  prev: readonly T[],
  next: readonly T[],
  field: F,
  keyOf: (item: T) => string,
  equals: (left: T, right: T) => boolean,
  remaining: () => number,
  push: (patch: ListPatch<F, T>) => boolean
): boolean {
  if (prev === next) return true;
  if (Math.abs(prev.length - next.length) > remaining()) return false;

  let i = 0;
  let j = 0;
  let prevKey = prev.length > 0 ? keyOf(prev[0]!) : '';
  let nextKey = next.length > 0 ? keyOf(next[0]!) : '';

  const advancePrev = (): boolean => {
    const lastKey = prevKey;
    i += 1;
    if (i < prev.length) {
      prevKey = keyOf(prev[i]!);
      if (!(lastKey < prevKey)) return false;
    }
    return true;
  };

  const advanceNext = (): boolean => {
    const lastKey = nextKey;
    j += 1;
    if (j < next.length) {
      nextKey = keyOf(next[j]!);
      if (!(lastKey < nextKey)) return false;
    }
    return true;
  };

  while (i < prev.length && j < next.length) {
    if (prevKey === nextKey) {
      const nextItem = next[j]!;
      if (
        !equals(prev[i]!, nextItem) &&
        !push({ op: 'replace', path: [field, j], value: nextItem })
      ) {
        return false;
      }
      if (!advancePrev() || !advanceNext()) return false;
    } else if (prevKey < nextKey) {
      if (!push({ op: 'remove', path: [field, j] }) || !advancePrev()) return false;
    } else {
      if (!push({ op: 'add', path: [field, j], value: next[j]! }) || !advanceNext()) return false;
    }
  }

  while (i < prev.length) {
    if (!push({ op: 'remove', path: [field, j] }) || !advancePrev()) return false;
  }

  while (j < next.length) {
    if (!push({ op: 'add', path: [field, j], value: next[j]! }) || !advanceNext()) return false;
  }

  return true;
}

function branchKey(branch: GitBranch): string {
  return branch.ref;
}

function tagKey(tag: GitTag): string {
  return tag.ref;
}

function remoteHeadKey(head: GitRemoteHead): string {
  // Trailing slash preserves `refs/remotes/<remote>/HEAD` order when one remote
  // name prefixes another (for example `foo-bar/` sorts before `foo/`).
  return `${head.remote}/`;
}

function sameRemote(left: GitRemote | undefined, right: GitRemote | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.name === right.name && left.url === right.url;
}

function sameDivergence(
  left: LocalBranch['divergence'],
  right: LocalBranch['divergence']
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.ahead === right.ahead && left.behind === right.behind;
}

function sameBranch(left: GitBranch, right: GitBranch): boolean {
  if (left === right) return true;
  if (left.type !== right.type || left.ref !== right.ref || left.oid !== right.oid) return false;
  if (left.type === 'remote' && right.type === 'remote') {
    return sameRemote(left.remote, right.remote);
  }
  if (left.type === 'local' && right.type === 'local') {
    const remoteEqual =
      left.remote === undefined && right.remote === undefined
        ? Object.hasOwn(left, 'remote') === Object.hasOwn(right, 'remote')
        : sameRemote(left.remote, right.remote);
    if (!remoteEqual) return false;
    return left.divergence === undefined && right.divergence === undefined
      ? Object.hasOwn(left, 'divergence') === Object.hasOwn(right, 'divergence')
      : sameDivergence(left.divergence, right.divergence);
  }
  return false;
}

function sameTag(left: GitTag, right: GitTag): boolean {
  if (left === right) return true;
  if (left.ref !== right.ref || left.oid !== right.oid) return false;
  if (left.message === undefined && right.message === undefined) {
    return Object.hasOwn(left, 'message') === Object.hasOwn(right, 'message');
  }
  return left.message === right.message;
}

function sameRemoteHead(left: GitRemoteHead, right: GitRemoteHead): boolean {
  return left === right || (left.remote === right.remote && left.ref === right.ref);
}
