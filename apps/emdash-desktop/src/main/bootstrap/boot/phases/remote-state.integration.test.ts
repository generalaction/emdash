import { parseRepositoryRef } from '@emdash/core/primitives/repository/api';
import type { GitRefsState, GitRemotesState } from '@emdash/core/runtimes/git/api';
import { gitContract } from '@emdash/core/runtimes/git/api';
import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import { defineContract } from '@emdash/wire/rpc';
import { expose, query } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveProjectEffectiveSettings } from '@core/features/projects/api/node/settings/effective-settings';
import { createRepoFactsCache } from '@core/features/projects/node/settings/repo-facts';
import { ProviderRepositoryService } from '@core/features/repository/node/provider-repository-service';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import type { GitRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { GitRepositoryService } from '@main/core/git/repository/service';

const selector = { repository: hostPathFromNative('/tmp/remote-state-test') };
const remotes: GitRemotesState = {
  remotes: [{ name: 'origin', url: 'https://github.com/example/repo.git' }],
};
const refs: GitRefsState = { branches: [], tags: [], remoteHeads: [] };

/** A git runtime whose `refs` read fails while `failing` is set. */
function gitRuntime() {
  const scope = createScope();
  const state = { failing: true };
  const provider = expose(gitContract.repository.model, {
    refs: query({
      fetch: async () => {
        if (state.failing) throw new Error('git branch -a failed (exit 128)');
        return refs;
      },
      scope,
    }),
    remotes: query({ fetch: async () => remotes, scope }),
  });
  const contract = defineContract({
    repository: defineContract({ model: gitContract.repository.model }),
  });
  const wire = createTestWire(contract, { repository: { model: provider } });
  return {
    git: wire.client as unknown as GitRuntimeClient,
    state,
    async dispose() {
      await wire.dispose();
      await scope.dispose();
    },
  };
}

describe('provider resolution after a failed repository read', () => {
  let runtime: ReturnType<typeof gitRuntime>;

  afterEach(async () => {
    await runtime.dispose();
  });

  it('reports a temporary failure, then resolves once the repository reads again', async () => {
    runtime = gitRuntime();
    const clock = createManualClock();
    const repoFacts = createRepoFactsCache(runtime.git, selector, true, clock);
    const settings = {
      getStoredGitSettings: async () => ({}),
      getPlacementContext: async () => ({
        hostWorktreeRoot: null,
        builtInWorktreeRoot: '/home/me/emdash/worktrees',
        homeDirectory: '/home/me',
        hostTmux: null,
        appDefaultTmux: false,
      }),
    };
    const repository = new GitRepositoryService(runtime.git as never, selector, () =>
      resolveProjectEffectiveSettings({ settings: settings as never, repoFacts })
    );
    const providers = new ProviderRepositoryService({
      projects: { requireAttached: () => ok({ gitRepository: repository } as never) },
      loadProject: async () => ({ id: 'project-1' }),
      router: {
        route: async (url) => ok({ integrationId: 'github', repository: parseRepositoryRef(url)! }),
      },
    });

    // The first read fails; asking again inside the cooldown must not answer invalid_remote.
    await expect(providers.resolveProject('project-1')).rejects.toThrow(/temporarily unavailable/);
    runtime.state.failing = false;
    await expect(providers.resolveProject('project-1')).rejects.toThrow(/temporarily unavailable/);

    await clock.advanceBy(2_000);
    const resolved = await providers.resolveProject('project-1');

    expect(resolved).toMatchObject({
      success: true,
      data: { provider: 'github', repositoryUrl: 'https://github.com/example/repo' },
    });
    await repoFacts.dispose();
  });
});
