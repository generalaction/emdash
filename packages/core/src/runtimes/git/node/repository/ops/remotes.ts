import type { GitRemote, GitRemotesState } from '#runtimes/git/api';
import type { BoundExec } from '#services/exec/api';

// git prints `<name>\t<url> (fetch|push)`, plus ` [<filter>]` on partial-clone fetch lines.
// The URL is verbatim and may contain spaces, so parse from both ends without regexes.
function parseRemoteVerboseLine(
  rawLine: string
): { name: string; url: string; kind: 'fetch' | 'push' } | null {
  let line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (line.endsWith(']')) {
    const annotation = line.lastIndexOf(' [');
    if (annotation === -1) return null;
    line = line.slice(0, annotation);
  }
  const kind = line.endsWith(' (fetch)') ? 'fetch' : line.endsWith(' (push)') ? 'push' : null;
  if (!kind) return null;
  const head = line.slice(0, line.length - kind.length - 3);
  const delimiter = head.indexOf('\t');
  if (delimiter <= 0 || delimiter === head.length - 1) return null;
  return { name: head.slice(0, delimiter), url: head.slice(delimiter + 1), kind };
}

export async function computeRemotesState(
  exec: BoundExec,
  signal?: AbortSignal
): Promise<GitRemotesState> {
  const { stdout } = await exec.exec(['remote', '-v'], { signal });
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
