import {
  normalizeRepositoryHost,
  parseRepositoryRef,
} from '@emdash/core/primitives/repository/api';
import type { Result } from '@emdash/shared';
import type { GitRepositoryStore } from '@core/features/source-control/api/browser/stores/git-repository-store';
import {
  formatFetchErrorDetail,
  formatPushErrorDetail,
} from '@core/features/source-control/api/git-error-messages';
import type {
  ProviderAccountRef,
  ProviderAccountSummary,
} from '@core/primitives/provider-accounts/api';

export type LinkRemoteRepository = Pick<
  GitRepositoryStore,
  'addRemote' | 'removeRemote' | 'fetchRemote' | 'refreshLocal' | 'refreshRemote'
>;
/** The checkout store's publish, typed structurally (tasks may only use source-control's api). */
export type LinkRemoteCheckout = {
  publishCurrentBranch(
    credentialAccount?: ProviderAccountRef,
    options?: { remote?: string }
  ): Promise<Result<unknown, Parameters<typeof formatPushErrorDetail>[0]>>;
};

export type LinkRemoteOutcome =
  | { success: true }
  /**
   * `remoteKept`: the remote is still configured after the failure. `linked`: the remote
   * was added and fetched and is kept on purpose; the publish was rejected or its outcome
   * is unknown.
   */
  | { success: false; error: string; remoteKept: boolean; linked?: true };

const DISMISSED = 'Add Remote was closed before the remote was linked.';

function errorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.length > 0) return error;
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return fallback;
}

/**
 * Adds `remoteName` → `url`, fetches it, and publishes the current branch.
 *
 * When the fetch fails, or the publish reports that the push failed, the remote this call
 * added is removed again, so the repository is back to the state it was in before (the
 * panel offers Add Remote, and a retry is a first attempt). Only a remote this call added is ever removed: if
 * `git remote add` fails (for example because the name is taken), nothing is undone.
 * A publish rejected because the remote already has commits keeps the remote: linking
 * worked, and the histories have to be integrated by hand. A publish that throws instead
 * of reporting a result also keeps the remote: the push may have gone through.
 *
 * `isActive` reports whether the dialog that started the call is still open. Once it
 * has gone, nothing new is started: no remote is added, and a remote added by this call
 * is removed again instead of being fetched or published.
 */
export async function linkRemoteAndPublish({
  repository,
  checkout,
  remoteName,
  url,
  credentialAccount,
  isActive = () => true,
}: {
  repository: LinkRemoteRepository;
  checkout: LinkRemoteCheckout;
  remoteName: string;
  url: string;
  credentialAccount?: ProviderAccountRef;
  isActive?: () => boolean;
}): Promise<LinkRemoteOutcome> {
  if (!isActive()) return { success: false, error: DISMISSED, remoteKept: false };
  let added: Awaited<ReturnType<LinkRemoteRepository['addRemote']>>;
  try {
    added = await repository.addRemote(remoteName, url);
  } catch (error) {
    repository.refreshRemote();
    return {
      success: false,
      error:
        `Adding remote "${remoteName}" did not report a result (${errorMessage(error, 'unknown error')}), ` +
        'so it is unknown whether it was added. Check your repository remotes before trying again.',
      remoteKept: true,
    };
  }
  if (!added.success) {
    return {
      success: false,
      error: errorMessage(added.error, 'Failed to add remote'),
      remoteKept: false,
    };
  }

  if (!isActive()) return undoAddedRemote(repository, remoteName, url, DISMISSED);

  let fetchFailure: string | null = null;
  try {
    const fetched = await repository.fetchRemote(credentialAccount, { remote: remoteName });
    if (!fetched.success) {
      fetchFailure = `Failed to fetch remote: ${formatFetchErrorDetail(fetched.error)}`;
    }
  } catch (error) {
    fetchFailure = errorMessage(error, 'An error occurred');
  }
  if (fetchFailure !== null) return undoAddedRemote(repository, remoteName, url, fetchFailure);
  if (!isActive()) return undoAddedRemote(repository, remoteName, url, DISMISSED);

  let published: Awaited<ReturnType<LinkRemoteCheckout['publishCurrentBranch']>>;
  try {
    published = await checkout.publishCurrentBranch(credentialAccount, { remote: remoteName });
  } catch (error) {
    // No result: the push may or may not have reached the remote, so the remote stays.
    repository.refreshLocal();
    repository.refreshRemote();
    return {
      success: false,
      error:
        `Publishing the branch did not report a result (${errorMessage(error, 'unknown error')}), ` +
        `so it is unknown whether it reached the remote. The remote "${remoteName}" (${url}) ` +
        'stays configured; check the branch on the remote before publishing again.',
      remoteKept: true,
      linked: true,
    };
  }
  if (published.success) {
    repository.refreshLocal();
    repository.refreshRemote();
    return { success: true };
  }
  if (published.error.type === 'rejected') {
    repository.refreshLocal();
    repository.refreshRemote();
    return {
      success: false,
      error:
        'Remote already has commits. Linking succeeded, but integrating histories must be resolved manually.',
      remoteKept: true,
      linked: true,
    };
  }
  // The push reported a failure, so nothing reached the remote: undo the add.
  return undoAddedRemote(
    repository,
    remoteName,
    url,
    `Failed to publish branch: ${formatPushErrorDetail(published.error)}`
  );
}

async function undoAddedRemote(
  repository: LinkRemoteRepository,
  remoteName: string,
  url: string,
  failure: string
): Promise<LinkRemoteOutcome> {
  let reason: string;
  try {
    const removed = await repository.removeRemote(remoteName);
    if (removed.success) return { success: false, error: failure, remoteKept: false };
    reason = errorMessage(removed.error, 'unknown error');
  } catch (error) {
    reason = errorMessage(error, 'unknown error');
  }
  repository.refreshRemote();
  return {
    success: false,
    error:
      `${failure} The remote "${remoteName}" (${url}) that was just added could not be removed ` +
      `(${reason}), so it is still configured and may not work. ` +
      `Remove it with \`git remote remove ${remoteName}\` before trying again.`,
    remoteKept: true,
  };
}

/** Accounts saved before hosts were recorded belong to the provider's public host. */
const PUBLIC_HOST: Partial<Record<string, string>> = {
  github: 'github.com',
  gitlab: 'gitlab.com',
};

/** The accounts that belong to the host of a pasted remote URL; no other may act on it. */
export function accountsForRemoteUrl(
  accounts: readonly ProviderAccountSummary[],
  url: string
): ProviderAccountSummary[] {
  const host = parseRepositoryRef(url)?.host;
  if (!host) return [];
  return accounts.filter((account) => {
    const accountHost = account.host ?? PUBLIC_HOST[account.providerId];
    return accountHost !== undefined && normalizeRepositoryHost(accountHost) === host;
  });
}

export type ForgeRepositoryRequest = {
  provider: 'github' | 'gitlab';
  accountId: string;
  owner: string;
  name: string;
  isPrivate: boolean;
};

/** A forge repository this modal created, remembered so a retry does not create it again. */
export type CreatedForgeRepository = { request: ForgeRepositoryRequest; url: string };

function sameRequest(a: ForgeRepositoryRequest, b: ForgeRepositoryRequest): boolean {
  return (
    a.provider === b.provider &&
    a.accountId === b.accountId &&
    a.owner === b.owner &&
    a.name === b.name &&
    a.isPrivate === b.isPrivate
  );
}

/**
 * Returns the repository created by an earlier attempt for the same request, or creates
 * it. Nothing is ever deleted on the forge: a repository created before a later step
 * failed is reused by the retry.
 */
export async function ensureForgeRepository(
  previous: CreatedForgeRepository | null,
  request: ForgeRepositoryRequest,
  create: (
    request: ForgeRepositoryRequest
  ) => Promise<{ success: true; url: unknown } | { success: false; error: string }>
): Promise<
  { success: true; repository: CreatedForgeRepository } | { success: false; error: string }
> {
  if (previous && sameRequest(previous.request, request)) {
    return { success: true, repository: previous };
  }
  const created = await create(request);
  if (!created.success) return created;
  if (typeof created.url !== 'string' || !created.url) {
    return { success: false, error: 'Created repository did not include a remote URL' };
  }
  return { success: true, repository: { request, url: created.url } };
}
