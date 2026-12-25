import { parseRepositoryRef } from '@emdash/core/primitives/repository/api';
import {
  branchNameOnRemote,
  shortName,
  type GitBranch,
  type GitRemote,
  type GitRemoteHead,
} from '@emdash/core/runtimes/git/api';
import type { RepoFacts, RepoRemoteFacts } from '@core/primitives/project-settings/api';

/**
 * Maps the synced repository live model to the blessed resolver's `RepoFacts`
 * (spec: github-git-settings §2), for the renderer's `GitRepositoryStore` and the
 * node-side cache (`features/projects/node/settings/repo-facts.ts`) alike. Remote
 * HEADs come from the refs state's `refs/remotes/<remote>/HEAD` symbolic refs.
 * When a remote's HEAD is unknown the resolver degrades to the well-known
 * branch candidates.
 */
export function buildRepoFacts(args: {
  remotes: GitRemote[];
  branches: GitBranch[];
  remoteHeads: GitRemoteHead[];
}): RepoFacts {
  const { remotes, branches, remoteHeads } = args;
  const remoteFacts: RepoRemoteFacts[] = remotes.map((remote) => ({
    name: remote.name,
    host: parseRepositoryRef(remote.url)?.host ?? null,
    headBranch: (() => {
      const head = remoteHeads.find((candidate) => candidate.remote === remote.name);
      return head ? branchNameOnRemote(head.ref, remote) : null;
    })(),
    branches: branches.flatMap((branch) =>
      branch.type === 'remote' && branch.remote.name === remote.name
        ? [branchNameOnRemote(branch.ref, branch.remote)]
        : []
    ),
  }));
  return {
    remotes: remoteFacts,
    localBranches: branches.flatMap((branch) =>
      branch.type === 'local' ? [shortName(branch.ref)] : []
    ),
  };
}
