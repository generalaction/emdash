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

/** Whether Parcel ignores a root-relative path, compiled the way its wrapper does. */
function parcelMatcher(globs: readonly string[]): (relative: string) => boolean {
  const regexes = globs.filter(isGlob).map((glob) => picomatch.makeRe(glob, { dot: true }));
  const paths = globs.filter((glob) => !isGlob(glob));
  return (relative) =>
    paths.some((p) => relative === p || relative.startsWith(`${p}/`)) ||
    regexes.some((regex) => regex.test(relative));
}

const PROFILES = {
  workspace: workspaceContentWatchIgnore(),
  files: normalizeExclusionPatterns([...DEFAULT_WATCHER_EXCLUDE]),
  fileSearch: [...new ExclusionPolicy(DEFAULT_SEARCH_EXCLUDE).watchIgnoreGlobs()],
  gitMetadata: gitMetadataWatchProfile().ignore,
};

describe('parcelIgnore', () => {
  it('rewrites the workspace profile into a path and two segment-walking extglobs', () => {
    expect(parcelIgnore(PROFILES.workspace)).toEqual([
      '.git',
      '*(*/)@(.watchman-cookie-*)',
      '*(*/)@(.git/objects|.git/subtree-cache|node_modules|.hg/store)*(/*)',
    ]);
  });

  it('keeps patterns it cannot rewrite unchanged', () => {
    expect(
      parcelIgnore(['worktrees/*/modules/**', '**/a/**/b', '**/{x,y}', 'src/*.log', '**', 'lfs/**'])
    ).toEqual(['lfs', 'worktrees/*/modules/**', '**/a/**/b', '**/{x,y}', 'src/*.log', '**']);
  });

  it('collapses the file-search profile to plain paths and one extglob', () => {
    const rewritten = parcelIgnore(PROFILES.fileSearch);
    expect(PROFILES.fileSearch.length).toBeGreaterThan(100);
    expect(rewritten.filter((glob) => glob.includes('*'))).toHaveLength(1);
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

  it.each(Object.entries(PROFILES))(
    'delivers the same events as the original %s list on a real tree',
    async (_name, ignore) => {
      const root = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-parcel-ignore-')));
      const files = [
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
      ];
      for (const file of files)
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });

      const seen = { original: new Set<string>(), rewritten: new Set<string>() };
      const subscribe = (ignoreList: string[], into: Set<string>) =>
        parcelWatcher.subscribe(
          root,
          (error, events) => {
            if (error) return;
            for (const event of events) into.add(path.relative(root, event.path));
          },
          { ignore: ignoreList, backend: process.platform === 'linux' ? 'inotify' : undefined }
        );
      const original = await subscribe([...ignore], seen.original);
      const rewritten = await subscribe(parcelIgnore(ignore), seen.rewritten);
      try {
        for (const file of files) await writeFile(path.join(root, file), file);
        await writeFile(path.join(root, 'sentinel.txt'), 'last');
        await expect
          .poll(() => seen.original.has('sentinel.txt') && seen.rewritten.has('sentinel.txt'))
          .toBe(true);

        expect([...seen.rewritten].sort()).toEqual([...seen.original].sort());
        const ignored = files.filter((file) => !seen.original.has(file));
        expect(ignored.length).toBeGreaterThan(0);
        expect(files.filter((file) => seen.original.has(file)).length).toBeGreaterThan(0);
      } finally {
        await original.unsubscribe();
        await rewritten.unsubscribe();
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});
