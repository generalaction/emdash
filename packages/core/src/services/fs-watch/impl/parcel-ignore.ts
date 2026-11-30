/** Glob syntax beyond `*`; a pattern using any of it is passed to Parcel unchanged. */
const GLOB_SYNTAX = /[?[\]{}()!+@|\\]/;

/**
 * Rewrites watch ignore globs into fewer patterns with the same meaning that @parcel/watcher can
 * test cheaply. On Linux, Parcel tests every crawled entry against every glob, and the regex
 * picomatch builds for `**\/x` runs a lookahead at every character. On a 300k-file tree the
 * workspace profile took 15 s to start and file-search's 302 s; rewritten, 3 s and 3.5 s.
 *
 * - `x` and `x/**` with a literal `x` become the plain path `x` (Parcel compares path prefixes).
 * - All `**\/x` become one `*(*\/)@(x|y)`, and all `**\/x/**` one `*(*\/)@(x|y)*(/*)`. These
 *   extglobs walk whole segments, so their regexes need no per-character lookahead. `x` may
 *   contain `/` and `*`.
 * - Anything else is passed through unchanged.
 */
export function parcelIgnore(globs: readonly string[]): string[] {
  const paths = new Set<string>();
  const anywhere = new Set<string>();
  const anywhereTree = new Set<string>();
  const rest: string[] = [];
  for (const glob of globs) {
    const tree = glob.endsWith('/**');
    const body = tree ? glob.slice(0, -3) : glob;
    if (!body || GLOB_SYNTAX.test(body) || body.includes('**', body.startsWith('**/') ? 3 : 0)) {
      rest.push(glob);
    } else if (body.startsWith('**/')) {
      (tree ? anywhereTree : anywhere).add(body.slice(3));
    } else if (!body.includes('*')) {
      paths.add(body);
    } else {
      rest.push(glob);
    }
  }
  const out = [...paths, ...rest];
  const leaves = [...anywhere].filter((name) => !anywhereTree.has(name));
  if (leaves.length > 0) out.push(`*(*/)@(${leaves.join('|')})`);
  if (anywhereTree.size > 0) out.push(`*(*/)@(${[...anywhereTree].join('|')})*(/*)`);
  return out;
}
