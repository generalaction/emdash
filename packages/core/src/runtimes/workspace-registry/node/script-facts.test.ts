import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import { workspaceRegistryStore, type WorkspaceRegistryDb } from './persistence/store';
import { branchNameForRef } from './remote-names';
import { WorkspaceRegistryRuntime } from './runtime';

describe('script workspace branch facts', () => {
  it('local slash branch keeps its full name in EMDASH_DEFAULT_BRANCH', () => {
    expect(branchNameForRef('release/2.0', ['origin'])).toBe('release/2.0');
    expect(branchNameForRef('origin/main', ['origin'])).toBe('main');
  });
});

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

describe('WorkspaceRegistryRuntime script facts', () => {
  let root: string;
  let handle: TempStoreHandle<WorkspaceRegistryDb>;
  let runtime: WorkspaceRegistryRuntime;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'script-facts-')));
    handle = await workspaceRegistryStore.openTemp();
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
    });
  });

  afterEach(async () => {
    runtime.dispose();
    handle.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('preserves a local slash branch in EMDASH_DEFAULT_BRANCH for script runs', async () => {
    const repositoryPath = path.join(root, 'repo');
    await fs.mkdir(repositoryPath);
    git(repositoryPath, 'init', '--initial-branch=main');
    git(repositoryPath, 'config', 'user.email', 'test@example.com');
    git(repositoryPath, 'config', 'user.name', 'Test');
    await fs.writeFile(path.join(repositoryPath, 'README.md'), 'repo\n');
    git(repositoryPath, 'add', '.');
    git(repositoryPath, 'commit', '-m', 'initial');
    git(repositoryPath, 'remote', 'add', 'origin', path.join(root, 'origin.git'));
    git(repositoryPath, 'branch', 'release/2.0');

    const repository = await runtime.createWorkspace({ workspaceId: 'repo', path: repositoryPath });
    expect(repository.success).toBe(true);
    const worktreePath = path.join(root, 'worktree');
    const worktree = await runtime.createWorktree({
      workspaceId: 'worktree',
      repositoryId: 'repo',
      branch: 'feature/script-facts',
      baseRef: 'release/2.0',
      path: worktreePath,
      preservePatterns: [],
    });
    expect(worktree.success).toBe(true);

    const facts = await (
      runtime as unknown as {
        scriptFactsFor(workspacePath: string): Promise<{
          workspaceId: string;
          defaultBranch?: string;
        }>;
      }
    ).scriptFactsFor(worktreePath);
    expect(facts).toMatchObject({
      workspaceId: 'worktree',
      defaultBranch: 'release/2.0',
    });
  });
});
