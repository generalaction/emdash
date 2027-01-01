import type { RegistryGitContext } from './git-context';

const EXEC_TIMEOUT_MS = 10_000;

export async function countBranchOnlyCommits(
  git: RegistryGitContext,
  repositoryPath: string,
  branches: readonly string[]
): Promise<{ commits: number; branches: string[] }> {
  const exec = git.exec(repositoryPath);
  const refs = branches.map((branch) => `refs/heads/${branch}`);
  const revList = await exec.exec(
    [
      'rev-list',
      '--ignore-missing',
      ...refs,
      '--not',
      ...branches.map((branch) => `--exclude=${branch}`),
      '--branches',
      '--remotes',
      '--tags',
      '--',
    ],
    { timeoutMs: EXEC_TIMEOUT_MS }
  );
  const lost = new Set(revList.stdout.split('\n').filter(Boolean));
  if (lost.size === 0) return { commits: 0, branches: [] };

  const tips = await exec.exec(['for-each-ref', '--format=%(objectname) %(refname)', ...refs], {
    timeoutMs: EXEC_TIMEOUT_MS,
  });
  const tipByRef = new Map(
    tips.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [oid, ref] = line.split(' ');
        return [ref!, oid!];
      })
  );
  return {
    commits: lost.size,
    branches: branches.filter((branch) => lost.has(tipByRef.get(`refs/heads/${branch}`) ?? '')),
  };
}
