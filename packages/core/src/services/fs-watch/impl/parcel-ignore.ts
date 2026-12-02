/** One path segment of plain characters, never `.` or `..`. */
const NAME = String.raw`(?!\.\.?(?:/|$))[\w.-]+`;
/** A relative path of plain segments: no glob syntax, quotes, empty segments, `.` or `..`. */
const PLAIN_PATH = new RegExp(String.raw`^${NAME}(?:/${NAME})*$`);
/**
 * A plain segment followed by one trailing `*`, as in `.watchman-cookie-*`. Not after a `.`: inside
 * an extglob picomatch reads `.*` as "a name that is not `.` or `..`", so `foo.*` would stop
 * matching `foo.` and `foo..`.
 */
const NAME_PREFIX = new RegExp(String.raw`^${NAME}(?<!\.)\*$`);

/**
 * Rewrites watch ignore globs into fewer patterns with the same meaning that @parcel/watcher can
 * test cheaply. On Linux, Parcel tests every crawled entry against every glob, and the regex
 * picomatch builds for `**\/x` runs a lookahead at every character. On a 300k-file tree the
 * workspace profile took 15 s to start and file-search's 302 s; rewritten, 3 s and 3.5 s.
 *
 * Only these shapes are rewritten, `p` being a relative path of plain segments:
 * - `p/**` becomes the plain path `p` (Parcel compares path prefixes);
 * - every `**\/p` and `**\/name*` joins one `*(*\/)@(p|name*)`, and every `**\/p/**` one
 *   `*(*\/)@(p|q)*(/*)`. These extglobs walk whole segments, so their regexes need no
 *   per-character lookahead.
 *
 * Every other pattern is passed through unchanged.
 */
export function parcelIgnore(globs: readonly string[]): string[] {
  const paths = new Set<string>();
  const leaves = new Set<string>();
  const trees = new Set<string>();
  const rest: string[] = [];
  for (const glob of globs) {
    const tree = glob.endsWith('/**');
    const body = tree ? glob.slice(0, -3) : glob;
    const name = body.startsWith('**/') ? body.slice(3) : undefined;
    if (name !== undefined && PLAIN_PATH.test(name)) (tree ? trees : leaves).add(name);
    else if (name !== undefined && !tree && NAME_PREFIX.test(name)) leaves.add(name);
    else if (tree && PLAIN_PATH.test(body)) paths.add(body);
    else rest.push(glob);
  }
  const out = [...paths, ...rest];
  const leafOnly = [...leaves].filter((name) => !trees.has(name));
  if (leafOnly.length > 0) out.push(`*(*/)@(${leafOnly.join('|')})`);
  if (trees.size > 0) out.push(`*(*/)@(${[...trees].join('|')})*(/*)`);
  return out;
}
