import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeCopyArtifacts } from './copy-artifacts';
import { createRegistryGitContext, type RegistryGitContext } from './git-context';

// Law: every path the artifact copy creates, writes, renames or deletes resolves inside the
// destination worktree, and every path it reads resolves inside the source checkout. Any
// component of a preserved entry's destination may be a real directory, missing, or a
// symlink to a directory inside the worktree, to one outside it, to itself, or to nothing:
// the entry lands at its resolved location when that is inside the worktree, and is
// otherwise skipped with a warning that names it without its contents. Nothing outside the
// worktree changes either way. Run count and seed come from tooling/vitest/setup-fast-check.mjs.

const CONTENT = 'PRESERVED=1\n';
const ENTRY = ['d1', 'd2', 'd3', 'f.local'];

type Kind = 'dir' | 'absent' | 'inside' | 'outside' | 'loop' | 'dangling';
const componentKind = fc.constantFrom<Kind>(
  'dir',
  'absent',
  'inside',
  'outside',
  'loop',
  'dangling'
);
// The entry itself: missing, or a link a write could follow (an existing entry is trusted).
const leafKind = fc.constantFrom<Kind>('absent', 'outside', 'dangling');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

/** Every path under `root` (links not followed) with its content or link target. */
async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const key = path.relative(root, full);
      if (entry.isSymbolicLink()) out[key] = `link:${await fs.readlink(full)}`;
      else if (entry.isDirectory()) {
        out[key] = 'dir';
        await walk(full);
      } else out[key] = `file:${await fs.readFile(full, 'utf8')}`;
    }
  }
  await walk(root);
  return out;
}

describe('executeCopyArtifacts destination containment', () => {
  let root: string;
  let repoPath: string;
  let gitContext: RegistryGitContext;
  let run = 0;

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-copy-paths-')));
    repoPath = path.join(root, 'repo');
    await fs.mkdir(path.join(repoPath, ...ENTRY.slice(0, -1)), { recursive: true });
    git(repoPath, 'init', '--initial-branch=main');
    await fs.writeFile(path.join(repoPath, '.gitignore'), '*.local\n');
    git(repoPath, 'add', '.');
    git(repoPath, 'commit', '-m', 'initial');
    await fs.writeFile(path.join(repoPath, ...ENTRY), CONTENT);
    gitContext = createRegistryGitContext();
  });

  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  /**
   * Builds the destination path component by component; returns where the entry would land
   * if it is reachable inside the worktree, or null when a component leaves it.
   */
  async function buildDestination(
    worktree: string,
    outside: string,
    kinds: Kind[]
  ): Promise<string | null> {
    let current = worktree;
    let inside = true;
    for (const [index, kind] of kinds.entries()) {
      const name = ENTRY[index]!;
      const at = path.join(current, name);
      const isLeaf = index === ENTRY.length - 1;
      if (kind === 'absent') return inside ? path.join(current, ...ENTRY.slice(index)) : null;
      if (kind === 'dir') {
        await fs.mkdir(at);
        current = at;
      } else if (kind === 'inside') {
        const target = path.join(worktree, `elsewhere-${index}`);
        await fs.mkdir(target);
        await fs.symlink(target, at);
        current = target;
      } else if (kind === 'outside') {
        const target = path.join(outside, `target-${index}`);
        await (isLeaf ? fs.writeFile(target, 'outside\n') : fs.mkdir(target));
        await fs.symlink(target, at);
        current = target;
        inside = false;
      } else {
        await fs.symlink(kind === 'loop' ? at : path.join(outside, 'missing'), at);
        return null;
      }
    }
    // Every component exists: the leaf is an existing link and is left as it is.
    return null;
  }

  it('creates, writes and renames only inside the worktree', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.tuple(componentKind, componentKind, componentKind, leafKind),
        async (kinds) => {
          run += 1;
          const worktree = path.join(root, `wt-${run}`);
          const outside = path.join(root, `outside-${run}`);
          await fs.mkdir(worktree);
          await fs.mkdir(outside);
          const landing = await buildDestination(worktree, outside, kinds);
          const outsideBefore = await snapshotTree(outside);
          const sourceBefore = await snapshotTree(repoPath);

          const outcome = await executeCopyArtifacts({
            git: gitContext,
            repositoryPath: repoPath,
            worktreePath: worktree,
            preservePatterns: [ENTRY.join('/')],
          });

          expect(outcome.status).toBe('succeeded');
          if (outcome.status !== 'succeeded') return;
          expect(await snapshotTree(outside)).toEqual(outsideBefore);
          expect(await snapshotTree(repoPath)).toEqual(sourceBefore);
          const tree = await snapshotTree(worktree);
          expect(Object.keys(tree).filter((key) => key.endsWith('-tmp'))).toEqual([]);
          for (const warning of outcome.warnings) expect(warning).not.toContain('PRESERVED');
          if (landing !== null) {
            expect(await fs.readFile(landing, 'utf8')).toBe(CONTENT);
            expect(outcome.warnings).toEqual([]);
          } else if (!kinds.slice(0, 3).every((kind) => kind === 'dir' || kind === 'inside')) {
            expect(outcome.warnings).toEqual([
              `Skipped preserved entry "${ENTRY.join('/')}": its path leaves the checkout`,
            ]);
          }
        }
      )
    );
    // Each case runs git and cp once; a wider FC_NUM_RUNS search needs more than the default.
  }, 120_000);

  it('reads only inside the source checkout, even if a source directory changes under it', async () => {
    const worktree = path.join(root, 'wt-source');
    const outside = path.join(root, 'outside-source');
    await fs.mkdir(worktree);
    await fs.mkdir(path.join(outside, 'd2', 'd3'), { recursive: true });
    await fs.writeFile(path.join(outside, 'd2', 'd3', 'f.local'), 'FROM-OUTSIDE\n');
    const moved = path.join(root, 'd1-moved');
    const context = createRegistryGitContext();
    const scheduled = context.schedule.run.bind(context.schedule);
    let slot = 0;
    // After the ignore check (slot 0), the source's first directory becomes a link out.
    context.schedule.run = ((work, task) =>
      scheduled(work, async () => {
        if (slot++ === 1) {
          await fs.rename(path.join(repoPath, 'd1'), moved);
          await fs.symlink(outside, path.join(repoPath, 'd1'));
        }
        return await task();
      })) as typeof context.schedule.run;

    try {
      const outcome = await executeCopyArtifacts({
        git: context,
        repositoryPath: repoPath,
        worktreePath: worktree,
        preservePatterns: [ENTRY.join('/')],
      });

      expect(outcome).toMatchObject({
        status: 'succeeded',
        warnings: [`Skipped preserved entry "${ENTRY.join('/')}": its path leaves the checkout`],
      });
      await expect(fs.access(path.join(worktree, ...ENTRY))).rejects.toThrow();
    } finally {
      await fs.rm(path.join(repoPath, 'd1'));
      await fs.rename(moved, path.join(repoPath, 'd1'));
    }
  });
});
