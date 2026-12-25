import { LOCAL_HOST_REF } from '#primitives/host/api';
import type { AutomationDeployment } from '../../api/deployment';
import type { AutomationRunConfigSnapshot } from '../../api/deployment';
import type { HostFileRef } from '#primitives/path/api';

export const worktree: { host: typeof LOCAL_HOST_REF; path: HostFileRef['path'] } = {
  host: LOCAL_HOST_REF,
  path: { root: { kind: 'posix' }, segments: ['tmp', 'wt-1'] },
};

export const configSnapshot: AutomationRunConfigSnapshot = {
  name: 'Nightly',
  schedule: { expr: '0 9 * * *', tz: 'America/Los_Angeles' },
  agent: {
    type: 'acp',
    start: { providerId: 'claude', initialQueue: [{ text: 'Review open PRs' }] },
  },
  workspace: {
    kind: 'worktree',
    repository: {
      host: LOCAL_HOST_REF,
      path: { root: { kind: 'posix' }, segments: ['Users', 'jona', 'repo'] },
    },
    worktreePoolPath: {
      root: { kind: 'posix' },
      segments: ['Users', 'jona', 'worktrees', 'repo-12345678'],
    },
    baseRemote: 'origin',
    preservePatterns: ['.env*'],
    git: {
      kind: 'create-branch',
      fromBranch: { type: 'local', branch: 'main' },
      pushRemote: 'fork',
    },
  },
};

export function deployment(overrides: Partial<AutomationDeployment> = {}): AutomationDeployment {
  return {
    automationId: 'auto-1',
    enabled: true,
    name: 'Nightly',
    schedule: { expr: '0 9 * * *', tz: 'UTC' },
    agent: {
      type: 'acp',
      start: { providerId: 'claude', initialQueue: [{ text: 'Review open PRs' }] },
    },
    workspace: {
      kind: 'worktree',
      repository: { host: LOCAL_HOST_REF, path: { root: { kind: 'posix' }, segments: ['repo'] } },
      worktreePoolPath: { root: { kind: 'posix' }, segments: ['worktrees', 'repo-12345678'] },
      baseRemote: 'origin',
      preservePatterns: ['.env*'],
      git: {
        kind: 'create-branch',
        fromBranch: { type: 'local', branch: 'main' },
        pushRemote: null,
      },
    },
    revision: 1,
    ...overrides,
  };
}
