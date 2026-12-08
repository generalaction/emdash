import { FilesRuntime } from '@emdash/core/runtimes/files/node';
import { createGitProcedures, GitRuntime } from '@emdash/core/runtimes/git/node';

/** Real host-side directory and Git discovery for desktop integration tests. */
export function createRepositoryTestHost() {
  const files = new FilesRuntime();
  const git = new GitRuntime();
  return {
    client: { files, git: createGitProcedures(git) },
    async dispose() {
      await files.dispose();
      await git.dispose();
    },
  };
}
