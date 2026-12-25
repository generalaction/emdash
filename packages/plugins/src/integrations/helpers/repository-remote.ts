import { err, ok, type Result } from '@emdash/shared';
import { parseRepositoryRef } from '@emdash/core/primitives/repository/api';
import type { IntegrationError } from '../types';
import { checkRemoteHostMatchesInstance } from './hosted-instance';

type ParsedRemote = { host: string; slug: string };

export type RemoteRepository = {
  owner: string;
  repo: string;
  slug: string;
};

/** Parse a repository URL and verify it targets the configured instance host. */
export function resolveInstanceRemote(
  repositoryUrl: string | undefined,
  instanceUrl: string,
  providerName: string
): Result<ParsedRemote, IntegrationError> {
  const remoteUrl = repositoryUrl?.trim();
  if (!remoteUrl) {
    return err({
      type: 'invalid_input',
      message: 'Repository URL is required.',
    });
  }

  const parsed = parseRepositoryRef(stripInstancePathPrefix(remoteUrl, instanceUrl));
  const remote = parsed ? { host: parsed.host, slug: parsed.nameWithOwner } : null;
  if (!remote) {
    return err({
      type: 'invalid_input',
      message: 'Unable to parse repository URL.',
    });
  }

  const hostMatch = checkRemoteHostMatchesInstance(remote.host, instanceUrl, providerName);
  if (!hostMatch.success) return err(hostMatch.error);

  return ok(remote);
}

function stripInstancePathPrefix(remoteUrl: string, instanceUrl: string): string {
  if (!/^https?:\/\//i.test(remoteUrl)) return remoteUrl;

  try {
    const remote = new URL(remoteUrl);
    const instance = new URL(instanceUrl);
    const instancePath = trimPath(instance.pathname);
    const remotePath = trimPath(remote.pathname);

    if (
      remote.origin !== instance.origin ||
      !instancePath ||
      (remotePath !== instancePath && !remotePath.startsWith(`${instancePath}/`))
    ) {
      return remoteUrl;
    }

    const slug = remotePath.slice(instancePath.length).replace(/^\/+/, '');
    return `${remote.protocol}//${remote.host}/${slug}${remote.search}${remote.hash}`;
  } catch {
    return remoteUrl;
  }
}

function trimPath(pathname: string): string {
  return pathname.replace(/^\/+|\/+$/g, '');
}

/** Resolve an `owner/repo` repository from a remote URL on the configured instance. */
export function resolveRemoteRepository(
  repositoryUrl: string | undefined,
  instanceUrl: string,
  providerName: string
): Result<RemoteRepository, IntegrationError> {
  const remote = resolveInstanceRemote(repositoryUrl, instanceUrl, providerName);
  if (!remote.success) return err(remote.error);

  const parts = remote.data.slug.split('/');
  const [owner, repo] = parts;
  if (parts.length !== 2 || !owner || !repo) {
    return err({
      type: 'invalid_input',
      message: 'Unable to extract owner/repo from remote URL.',
    });
  }

  return ok({ owner, repo, slug: `${owner}/${repo}` });
}
