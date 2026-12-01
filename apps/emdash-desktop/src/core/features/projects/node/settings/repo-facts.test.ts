import type { GitRefsState, GitRemotesState } from '@emdash/core/runtimes/git/api';
import { gitContract } from '@emdash/core/runtimes/git/api';
import { createScope } from '@emdash/shared/concurrency';
import { createManualClock } from '@emdash/shared/testing';
import { defineContract } from '@emdash/wire/rpc';
import { expose, query } from '@emdash/wire/state';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { hostPathFromNative } from '@core/primitives/desktop-runtime/api';
import type { GitRuntimeClient } from '@core/services/runtime-broker/api/clients';
import { createRepoFactsCache } from './repo-facts';

const repository = { repository: hostPathFromNative('/tmp/repo-facts-test') };
const remotes: GitRemotesState = {
  remotes: [{ name: 'origin', url: 'https://github.com/example/repo.git' }],
};
const refs: GitRefsState = { branches: [], tags: [], remoteHeads: [] };

/** A git runtime whose `refs` read fails while `failing` is set; counts reads like git spawns. */
function gitRuntime() {
  const scope = createScope();
  const reads = { refs: 0, remotes: 0 };
  const state = { failing: true };
  const provider = expose(gitContract.repository.model, {
    refs: query({
      fetch: async () => {
        reads.refs += 1;
        if (state.failing) throw new Error('git branch -a failed (exit 128)');
        return refs;
      },
      scope,
    }),
    remotes: query({
      fetch: async () => {
        reads.remotes += 1;
        return remotes;
      },
      scope,
    }),
  });
  // Only the repository model is served: repo-facts reads nothing else.
  const contract = defineContract({
    repository: defineContract({ model: gitContract.repository.model }),
  });
  const wire = createTestWire(contract, { repository: { model: provider } });
  return {
    git: wire.client as unknown as GitRuntimeClient,
    reads,
    state,
    async dispose() {
      await wire.dispose();
      await scope.dispose();
    },
  };
}

async function settled<T>(promise: Promise<T>): Promise<{ done: boolean; value?: T }> {
  let outcome: { done: boolean; value?: T } = { done: false };
  void promise.then((value) => (outcome = { done: true, value }));
  for (let turn = 0; turn < 50; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (outcome.done) break;
  }
  return outcome;
}

describe('createRepoFactsCache on a failing repository', () => {
  let runtime: ReturnType<typeof gitRuntime>;

  afterEach(async () => {
    await runtime.dispose();
  });

  it('answers null to every read waiting on the failed subscription', async () => {
    runtime = gitRuntime();
    const cache = createRepoFactsCache(runtime.git, repository, true, createManualClock());

    // As resolveEffectiveAccount does for github and gitlab at once.
    const both = await settled(Promise.all([cache.get(), cache.get()]));

    expect(both).toEqual({ done: true, value: [null, null] });
    await cache.dispose();
  });

  it('answers a burst of reads after a failure without subscribing again', async () => {
    runtime = gitRuntime();
    const clock = createManualClock();
    const cache = createRepoFactsCache(runtime.git, repository, true, clock);

    for (let call = 0; call < 200; call += 1) expect(await cache.get()).toBeNull();

    expect(runtime.reads.refs).toBe(1);
    await cache.dispose();
  });

  it('reads again once the cooldown has passed', async () => {
    runtime = gitRuntime();
    const clock = createManualClock();
    const cache = createRepoFactsCache(runtime.git, repository, true, clock);
    expect(await cache.get()).toBeNull();
    runtime.state.failing = false;

    await clock.advanceBy(1_999);
    expect(await cache.get()).toBeNull();
    expect(runtime.reads.refs).toBe(1);

    await clock.advanceBy(1);
    expect(await cache.get()).toMatchObject({ remotes: [{ name: 'origin' }] });
    expect(runtime.reads.refs).toBe(2);
    await cache.dispose();
  });
});
