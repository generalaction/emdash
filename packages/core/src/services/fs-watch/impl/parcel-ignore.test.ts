import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import parcelWatcher from '@parcel/watcher';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SEARCH_EXCLUDE,
  DEFAULT_WATCHER_EXCLUDE,
  ExclusionPolicy,
  normalizeExclusionPatterns,
} from '#primitives/exclusion-policy/api';
import { gitMetadataWatchProfile, workspaceContentWatchIgnore } from '#services/fs-watch/api';
import { parcelIgnore } from './parcel-ignore';

// The matchers @parcel/watcher's wrapper uses to split and compile an ignore list.
const parcelRequire = createRequire(createRequire(import.meta.url).resolve('@parcel/watcher'));
const isGlob = parcelRequire('is-glob') as (value: string) => boolean;
const picomatch = parcelRequire('picomatch') as {
  makeRe(glob: string, options: { dot: boolean }): RegExp;
};

const ROOT = '/tmp/work/root';

/**
 * Whether Parcel ignores a path under {@link ROOT}, decided the way its wrapper and Watcher.cc do:
 * a non-glob entry is resolved against the root and compared as a path prefix, a glob is compiled
 * by picomatch and matched against the root-relative path.
 */
function parcelMatcher(globs: readonly string[]): (relative: string) => boolean {
  const regexes = globs.filter(isGlob).map((glob) => picomatch.makeRe(glob, { dot: true }));
  const paths = globs.filter((glob) => !isGlob(glob)).map((glob) => path.resolve(ROOT, glob));
  return (relative) => {
    const absolute = `${ROOT}/${relative}`;
    return (
      paths.some((p) => absolute === p || absolute.startsWith(`${p}/`)) ||
      regexes.some((regex) => regex.test(relative))
    );
  };
}

const PROFILES = {
  workspace: workspaceContentWatchIgnore(),
  files: normalizeExclusionPatterns([...DEFAULT_WATCHER_EXCLUDE]),
  fileSearch: [...new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE).watchIgnoreGlobs()],
  gitMetadata: gitMetadataWatchProfile().ignore,
};

/** Patterns that must not be rewritten into something broader (review of #3517). */
const UNSAFE = [
  '../**',
  '/tmp/**',
  'a/../b/**',
  '**/build-*/**',
  '**/"b',
  '"b/**',
  '**/',
  '**//**',
  './b/**',
  'C:/work/**',
  '**/foo.*',
  '**/..*',
  '**/...*',
  '**/a.b.*',
  '**/.*',
];

/** Deterministic PRNG (mulberry32). */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PATTERN_SEGMENTS = [
  'a',
  'b',
  'build',
  'build-*',
  'x*',
  '*',
  '**',
  '.',
  '..',
  '',
  '.git',
  'node_modules',
  'objects',
  '"b',
  'b"',
  '.hidden',
  'a.b',
  '-x',
  'tmp',
  'work',
  'C:',
  'foo.*',
  '..*',
  '.*',
  'a.b.*',
];
const PATH_SEGMENTS = [
  'a',
  'b',
  'build',
  'build-1',
  'build-dir',
  'x1',
  '.git',
  'node_modules',
  'objects',
  '"b',
  'b"',
  '.hidden',
  'a.b',
  '-x',
  'tmp',
  'work',
  'root',
  'src',
  'foo',
  'foo.',
  'foo..',
  'foo.x',
  '...',
  'a.b.',
  '.x',
];

function randomPattern(next: () => number): string {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const segments = Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(PATTERN_SEGMENTS));
  const separator = next() < 0.1 ? '//' : '/';
  return `${pick(['', '', '**/', '**/', '/', './', '../', '/tmp/'])}${segments.join(separator)}${pick(['', '/**', '/**', '/*', '/'])}`;
}

function randomPaths(next: () => number, count: number): string[] {
  return Array.from({ length: count }, () =>
    Array.from(
      { length: 1 + Math.floor(next() * 4) },
      () => PATH_SEGMENTS[Math.floor(next() * PATH_SEGMENTS.length)]!
    ).join('/')
  );
}

describe('parcelIgnore', () => {
  it('rewrites the workspace profile into a path and two segment-walking extglobs', () => {
    expect(parcelIgnore(PROFILES.workspace)).toEqual([
      '.git',
      '*(*/)@(.watchman-cookie-*)',
      '*(*/)@(.git/objects|.git/subtree-cache|node_modules|.hg/store)*(/*)',
    ]);
  });

  it('collapses the file-search profile to plain paths and one extglob', () => {
    const rewritten = parcelIgnore(PROFILES.fileSearch);
    expect(PROFILES.fileSearch.length).toBeGreaterThan(100);
    expect(rewritten.filter((glob) => glob.includes('*'))).toHaveLength(1);
  });

  it('passes every pattern outside the proven shapes through unchanged', () => {
    const other = ['worktrees/*/modules/**', '**/a/**/b', '**/{x,y}', 'src/*.log', '**', 'b'];
    expect(parcelIgnore([...UNSAFE, ...other])).toEqual([...UNSAFE, ...other]);
  });

  it.each(Object.entries(PROFILES))(
    'ignores exactly the same paths as the original %s list',
    (_name, ignore) => {
      const segments = ['a', 'src', '.hidden', 'node_modules', '.git', 'objects', 'modules', 'lfs'];
      segments.push(
        'worktrees',
        'dist',
        'build',
        '.watchman-cookie-1',
        '.DS_Store',
        '.hg',
        'store'
      );
      const original = parcelMatcher(ignore);
      const rewritten = parcelMatcher(parcelIgnore(ignore));
      const paths: string[] = [];
      const walk = (prefix: string[], depth: number): void => {
        if (prefix.length > 0) paths.push(prefix.join('/'));
        if (depth === 0) return;
        for (const segment of segments) walk([...prefix, segment], depth - 1);
      };
      walk([], 3);
      expect(paths.filter((relative) => original(relative) !== rewritten(relative))).toEqual([]);
      expect(paths.some(original)).toBe(true);
      expect(paths.every(original)).toBe(false);
    }
  );

  it('ignores exactly the same paths as the original for 2,000 random pattern lists', () => {
    const mismatches: string[] = [];
    let changedLists = 0;
    for (let seed = 1; seed <= 2_000; seed += 1) {
      const next = random(seed);
      const ignore = Array.from({ length: 1 + Math.floor(next() * 4) }, () => randomPattern(next));
      const rewrittenList = parcelIgnore(ignore);
      if (JSON.stringify(rewrittenList) !== JSON.stringify(ignore)) changedLists += 1;
      const original = parcelMatcher(ignore);
      const rewritten = parcelMatcher(rewrittenList);
      for (const relative of randomPaths(next, 60)) {
        if (original(relative) !== rewritten(relative)) {
          mismatches.push(`seed ${seed}: ${JSON.stringify(ignore)} on ${relative}`);
        }
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    // The grammar must also reach the shapes that are rewritten, not only the pass-through ones.
    expect(changedLists).toBeGreaterThan(200);
  });
});

describe.runIf(process.platform === 'linux')('parcelIgnore against a real watcher', () => {
  const FILES = [
    'src/index.ts',
    'src/deep/nested/file.ts',
    'node_modules/pkg/index.js',
    'src/node_modules/pkg/index.js',
    '.git/HEAD',
    '.git/objects/ab/cdef',
    'refs/heads/main',
    'objects/ab/cdef',
    'lfs/objects/x',
    'sub/.git/objects/ab/cd',
    'pkg/.watchman-cookie-123',
    'dist/out.js',
    'packages/a/dist/out.js',
    'packages/a/build/out.js',
    '.DS_Store',
    'docs/readme.md',
    'b/file.txt',
    'a/b/file.txt',
    'build-1',
    'build-dir/file.txt',
    'pkg/build-2',
    '"b',
    'foo.',
    'foo..',
    'x/foo.',
    'x/foo..',
    'foo.txt',
    '...',
    'x/...',
    'a.b.',
  ];

  /** Events seen under the original and the rewritten list for one write to every file. */
  async function eventsFor(ignoreFor: (root: string) => string[]) {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-parcel-ignore-')));
    const ignore = ignoreFor(root);
    for (const file of FILES) await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    const seen = { original: new Set<string>(), rewritten: new Set<string>() };
    const subscribe = (list: string[], into: Set<string>) =>
      parcelWatcher.subscribe(
        root,
        (error, events) => {
          if (error) return;
          for (const event of events) into.add(path.relative(root, event.path));
        },
        { ignore: list, backend: 'inotify' }
      );
    const original = await subscribe(ignore, seen.original);
    const rewritten = await subscribe(parcelIgnore(ignore), seen.rewritten);
    try {
      for (const file of FILES) await writeFile(path.join(root, file), file);
      await writeFile(path.join(root, 'sentinel.txt'), 'last');
      await expect
        .poll(() => seen.original.has('sentinel.txt') && seen.rewritten.has('sentinel.txt'))
        .toBe(true);
      return { original: [...seen.original].sort(), rewritten: [...seen.rewritten].sort() };
    } finally {
      await original.unsubscribe();
      await rewritten.unsubscribe();
      await rm(root, { recursive: true, force: true });
    }
  }

  it.each(Object.entries(PROFILES))(
    'delivers the same events as the original %s list',
    async (_name, ignore) => {
      const { original, rewritten } = await eventsFor(() => [...ignore]);
      expect(rewritten).toEqual(original);
      expect(FILES.filter((file) => !original.includes(file)).length).toBeGreaterThan(0);
    }
  );

  it.each(UNSAFE)('delivers the same events as the original for %s', async (pattern) => {
    const { original, rewritten } = await eventsFor((root) => [
      pattern === '/tmp/**' ? `${path.dirname(root)}/**` : pattern,
      ...PROFILES.workspace,
    ]);
    expect(rewritten).toEqual(original);
    expect(original).toContain('src/index.ts');
  });
});
