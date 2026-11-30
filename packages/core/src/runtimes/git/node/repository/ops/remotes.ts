import type { GitRemote, GitRemotesState } from '#runtimes/git/api';
import type { BoundExec } from '#services/exec/api';

function parseRemoteVerboseLine(
  line: string
): { name: string; url: string; kind: 'fetch' | 'push' } | null {
  const suffix = line.match(/\s+\((fetch|push)\)(?:\s+\[[^\]]+\])?$/);
  if (!suffix) return null;
  const head = line.slice(0, suffix.index).trim();
  const delimiter = head.search(/\s/);
  if (delimiter === -1) return null;
  const name = head.slice(0, delimiter);
  const url = head.slice(delimiter).trim();
  if (!name || !url) return null;
  return { name, url, kind: suffix[1] as 'fetch' | 'push' };
}

export async function computeRemotesState(exec: BoundExec): Promise<GitRemotesState> {
  const { stdout } = await exec.exec(['remote', '-v']);
  const seen = new Set<string>();
  const remotes: GitRemote[] = [];

  for (const line of stdout.trim().split('\n').filter(Boolean)) {
    const parsed = parseRemoteVerboseLine(line);
    if (!parsed || parsed.kind !== 'fetch') continue;
    if (seen.has(parsed.name)) continue;
    seen.add(parsed.name);
    remotes.push({ name: parsed.name, url: parsed.url });
  }

  return { remotes };
}

export function remoteNameForRepositoryUrl(url: string): string {
  const withoutSuffix = url.replace(/\.git$/, '');
  const tail = withoutSuffix.split(/[/:]/).filter(Boolean).slice(-2).join('-');
  return `fork-${tail || 'remote'}`.replace(/[^A-Za-z0-9._-]/g, '-');
}
