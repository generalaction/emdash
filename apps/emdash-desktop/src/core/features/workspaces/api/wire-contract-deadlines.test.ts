import { defineContract } from '@emdash/wire/rpc';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspacesWireContract as workspaces } from './wire-contract';

/**
 * Renderer procedures that wait on host worktree work with no fixed bound must not carry
 * the default call deadline (8a35e58041, #3352: a slow re-provision was reported as
 * failed while main was still running it).
 */
const longRunningVerbs = {
  reprovision: { workspaceId: 'ws-task' },
  removeAndReprovision: { workspaceId: 'ws-task' },
  delete: { workspaceId: 'ws-task' },
  cleanArtifacts: { projectId: 'project-1', workspaceId: 'ws-task' },
} as const;

type LongRunningVerb = keyof typeof longRunningVerbs;

const longRunningContract = defineContract({
  reprovision: workspaces.reprovision,
  removeAndReprovision: workspaces.removeAndReprovision,
  delete: workspaces.delete,
  cleanArtifacts: workspaces.cleanArtifacts,
});

function busyMain() {
  const started = vi.fn();
  const working = () =>
    new Promise<never>(() => {
      started();
    });
  const wire = createTestWire(longRunningContract, {
    reprovision: working,
    removeAndReprovision: working,
    delete: working,
    cleanArtifacts: working,
  });
  return { wire, started };
}

describe('workspaces wire call deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(Object.keys(longRunningVerbs) as LongRunningVerb[])(
    '%s waits for main work that outlasts the default call deadline',
    async (verb) => {
      const main = busyMain();
      try {
        let settled = false;
        const invoke = main.wire.client[verb] as (input: unknown) => Promise<unknown>;
        const pending = invoke(longRunningVerbs[verb]).finally(() => {
          settled = true;
        });
        void pending.catch(() => undefined);

        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(main.started).toHaveBeenCalledOnce();
        expect(settled).toBe(false);
      } finally {
        await main.wire.dispose();
      }
    }
  );
});
