export const provenanceConfig = JSON.stringify({
  version: '2',
  git: {
    kind: 'create-branch',
    branchName: 'feature/example',
    fromBranch: { type: 'local', branch: 'main' },
    pushBranch: false,
  },
  workspace: { kind: 'new-worktree' },
});
