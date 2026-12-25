import { vi } from 'vitest';

/** A reachable host whose workspace registry verbs succeed. Every call returns fresh mocks. */
export function makeRuntimes() {
  const registry = {
    deleteWorktree: vi.fn(async (_input: { workspaceId: string; deleteBranch: boolean }) => ({
      success: true as const,
      data: undefined,
    })),
    deleteWorkspace: vi.fn(async (_input: { workspaceId: string }) => ({
      success: true as const,
      data: undefined,
    })),
  };
  const runtimes = {
    client: vi.fn(async () => ({
      success: true as const,
      data: { workspaceRegistry: registry },
    })),
  };
  return { registry, runtimes };
}

/** A host whose runtime client cannot be reached. Every call returns fresh mocks. */
export function unreachableRuntimes() {
  return {
    client: vi.fn(async () => ({
      success: false as const,
      error: { type: 'host-unreachable' as const, message: 'ssh down' },
    })),
  };
}
