import { err, ok, type Result } from '@emdash/shared';
import { isOneOf, trimWhile } from '@emdash/shared/util';

export type RepositoryRef = {
  host: string;
  owner: string;
  repo: string;
  nameWithOwner: string;
  repositoryUrl: string;
};

export type RepositoryRefParseError = {
  type: 'invalid-repository-ref';
  input: string;
};

export function isGitHubDotComHost(host: string): boolean {
  return normalizeRepositoryHost(host) === 'github.com';
}

export function normalizeRepositoryHost(host: string): string {
  const value = host.trim().toLowerCase();
  return value === 'www.github.com' ? 'github.com' : value;
}

function stripGitSuffix(value: string): string {
  return value.toLowerCase().endsWith('.git') ? value.slice(0, -4) : value;
}

const isSlash = isOneOf('/');

function normalizeSlug(slug: string): string | null {
  // trimWhile, not /\/+$/: the end-anchored regex is quadratic on long slash runs.
  // Trim slashes before stripping `.git`, so `o/r.git/` is `o/r`, not `o/r.git`.
  const value = stripGitSuffix(trimWhile(slug.trim(), isSlash));
  if (!value || value.includes('\\')) return null;
  const parts = value.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return parts.join('/');
}

function toRepositoryRef(host: string, slug: string): RepositoryRef | null {
  const normalizedHost = normalizeRepositoryHost(host);
  const nameWithOwner = normalizeSlug(slug);
  if (!normalizedHost || !nameWithOwner) return null;

  const parts = nameWithOwner.split('/');
  const repo = parts.at(-1);
  const owner = parts.slice(0, -1).join('/');
  if (!owner || !repo) return null;

  return {
    host: normalizedHost,
    owner,
    repo,
    nameWithOwner,
    repositoryUrl: `https://${normalizedHost}/${nameWithOwner}`,
  };
}

export function parseRepositoryRef(
  input?: string | null,
  options: { defaultHost?: string } = {}
): RepositoryRef | null {
  const value = input?.trim();
  if (!value) return null;

  if (!value.includes('://')) {
    // Without a user, a one-letter host is a Windows drive and `host::` names a remote helper.
    const scpMatch =
      /^[^@\s]+@([^:\s]+):(.+)$/.exec(value) ?? /^([^@:/\\\s]{2,}):(?!:)(.+)$/.exec(value);
    if (scpMatch) return toRepositoryRef(scpMatch[1], scpMatch[2]);
  }

  if (value.startsWith('ssh://')) {
    const sshMatch = /^ssh:\/\/(?:[^@\s/]+@)?([^/:\s]+)(?::\d+)?\/(.+)$/i.exec(value);
    if (sshMatch) return toRepositoryRef(sshMatch[1], sshMatch[2]);
    try {
      const parsed = new URL(value);
      if (!parsed.hostname) return null;
      return toRepositoryRef(parsed.hostname, parsed.pathname);
    } catch {
      return null;
    }
  }

  if (value.startsWith('http://') || value.startsWith('https://')) {
    try {
      const parsed = new URL(value);
      if (!parsed.host) return null;
      return toRepositoryRef(parsed.host, parsed.pathname);
    } catch {
      return null;
    }
  }

  if (options.defaultHost) {
    const canonicalMatch = /^([^/\s:]+(?:\/[^/\s?#]+)+?)(?:\.git)?$/i.exec(value);
    if (canonicalMatch) return toRepositoryRef(options.defaultHost, canonicalMatch[1]);
  }

  return null;
}

/**
 * The repository URL to key and compare repositories by. Hosts resolve owner and repository names
 * case-insensitively, so the key folds case; `parseRepositoryRef` keeps the spelling for display.
 *
 * `aliasOf` is the host of a related repository: a URL on the same instance is keyed under that
 * host's spelling, because SSH remotes omit the web port and `www.` names the same instance.
 */
export function repositoryUrlKey(
  input?: string | null,
  options: { aliasOf?: string } = {}
): string | null {
  const repository = parseRepositoryRef(input);
  if (!repository) return null;
  const { aliasOf } = options;
  const host = aliasOf && isSameInstanceHost(repository.host, aliasOf) ? aliasOf : repository.host;
  return `https://${host}/${repository.nameWithOwner}`.toLowerCase();
}

/** Whether two hosts can name one instance: equal names, and ports that do not contradict. */
function isSameInstanceHost(left: string, right: string): boolean {
  const [a, b] = [left, right].map((host) => {
    const [, name, port] = /^(?:www\.)?(.*?)(?::(\d+))?$/.exec(normalizeRepositoryHost(host)) ?? [];
    return { name, port };
  });
  return a.name === b.name && (!a.port || !b.port || a.port === b.port);
}

export function parseRepositoryRefResult(
  input: string,
  options: { defaultHost?: string } = {}
): Result<RepositoryRef, RepositoryRefParseError> {
  const repository = parseRepositoryRef(input, options);
  return repository
    ? ok(repository)
    : err({
        type: 'invalid-repository-ref',
        input,
      });
}

export function splitNameWithOwner(nameWithOwner: string): { owner: string; repo: string } {
  const parsed = parseRepositoryRef(nameWithOwner, { defaultHost: 'github.com' });
  if (!parsed || parsed.nameWithOwner !== nameWithOwner.trim()) {
    throw new Error(`Invalid nameWithOwner: "${nameWithOwner}" (expected "owner/repo")`);
  }
  return { owner: parsed.owner, repo: parsed.repo };
}
