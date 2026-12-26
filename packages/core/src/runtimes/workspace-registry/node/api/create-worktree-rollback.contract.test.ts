import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ManualClock } from '@emdash/shared/testing';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
import { workspaceRegistryContract } from '#runtimes/workspace-registry/api';
import {
  workspaceRegistryStore,
  type WorkspaceRegistryDb,
} from '#runtimes/workspace-registry/node/persistence/store';
import { WorkspaceRegistryRuntime } from '#runtimes/workspace-registry/node/runtime';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import { exists, git, makeRepo } from '../registry-test-support';
import { createWorkspaceRegistryController } from './controller';

// A creation that a post-checkout hook fails must leave nothing in the way of its retry,
// and a worktree it does create must be deletable (that is, not locked).

describe('workspace registry createWorktree rollback', () => {
  let root: string;
  let repoPath: string;
  let handle: TempStoreHandle<WorkspaceRegistryDb>;
  let runtime: WorkspaceRegistryRuntime;
  let wire: TestWire<typeof workspaceRegistryContract>;

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-create-rollback-')));
    repoPath = await makeRepo(root, 'repo');
    handle = await workspaceRegistryStore.openTemp();
    runtime = new WorkspaceRegistryRuntime({
      attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
      handle,
      clock: new ManualClock(10_000),
    });
    wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));
  });

  afterEach(async () => {
    wire.dispose();
    runtime.dispose();
    handle.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('cleans up after a failing post-checkout hook, retries, and deletes', async () => {
    const hook = path.join(repoPath, '.git', 'hooks', 'post-checkout');
    await fs.mkdir(path.dirname(hook), { recursive: true });
    await fs.writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
    const worktreePath = path.join(root, 'wt');
    const input = {
      workspaceId: 'ws-wt',
      repositoryId: 'ws-repo',
      branch: 'feature/hook',
      baseRef: 'main',
      path: worktreePath,
      preservePatterns: [],
    };

    expect(await wire.client.createWorktree(input)).toMatchObject({
      success: false,
      error: { type: 'stage-failed', stage: 'add-worktree' },
    });
    expect(await exists(worktreePath)).toBe(false);
    expect(git(repoPath, 'branch', '--list', 'feature/hook')).toBe('');

    await fs.rm(hook);
    expect(await wire.client.createWorktree(input)).toMatchObject({ success: true });
    expect(git(worktreePath, 'branch', '--show-current')).toBe('feature/hook');
    expect(git(repoPath, 'worktree', 'list', '--porcelain')).not.toContain('locked');

    expect(
      await wire.client.deleteWorktree({ workspaceId: 'ws-wt', deleteBranch: true })
    ).toMatchObject({ success: true });
    expect(await exists(worktreePath)).toBe(false);
  });
});
