import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  accountsForRemoteUrl,
  ensureForgeRepository,
  linkRemoteAndPublish,
  type ForgeRepositoryRequest,
  type LinkRemoteCheckout,
  type LinkRemoteRepository,
} from './add-remote-flow';

const BAD_URL = 'https://does-not-resolve.invalid/owner/repo.git';
const GOOD_URL = 'file:///srv/git/repo.git';

/**
 * A repository whose remotes behave like git's: `addRemote` fails when the name is taken,
 * `removeRemote` fails when it is missing. Fetch and publish succeed only for GOOD_URL.
 */
function fakeRepository(initial: Record<string, string> = {}) {
  const remotes = new Map(Object.entries(initial));
  const repository = {
    remotes,
    addRemote: vi.fn(async (name: string, url: string) => {
      if (remotes.has(name)) {
        return err({ type: 'git_error', message: `error: remote ${name} already exists.` });
      }
      remotes.set(name, url);
      return ok({ data: undefined, cursors: [], settled: true });
    }),
    removeRemote: vi.fn(async (name: string) => {
      if (!remotes.delete(name)) {
        return err({ type: 'git_error', message: `error: No such remote: '${name}'` });
      }
      return ok({ data: undefined, cursors: [], settled: true });
    }),
    fetchRemote: vi.fn(async () =>
      [...remotes.values()].includes(GOOD_URL)
        ? ok(undefined)
        : err({ type: 'network_error', message: 'Could not resolve host' })
    ),
    refreshLocal: vi.fn(),
    refreshRemote: vi.fn(),
  };
  const checkout = {
    publishCurrentBranch: vi.fn(async () => ok({ output: '' })),
  };
  return {
    remotes,
    repository,
    checkout,
    link: (url: string, remoteName = 'origin', isActive?: () => boolean) =>
      linkRemoteAndPublish({
        repository: repository as unknown as LinkRemoteRepository,
        checkout: checkout as unknown as LinkRemoteCheckout,
        remoteName,
        url,
        isActive,
      }),
  };
}

describe('accountsForRemoteUrl', () => {
  const account = (providerId: string, accountId: string, host?: string) => ({
    providerId,
    accountId,
    host,
    isDefault: false,
    displayName: accountId,
  });
  const accounts = [
    account('github', 'gh', 'github.com'),
    account('github', 'gh-legacy'),
    account('github', 'ghe', 'git.example.com'),
    account('gitlab', 'gl', 'gitlab.com'),
  ];

  it.each([
    ['https://github.com/acme/repo.git', ['gh', 'gh-legacy']],
    ['git@github.com:acme/repo.git', ['gh', 'gh-legacy']],
    ['https://git.example.com/acme/repo', ['ghe']],
    ['https://gitlab.com/group/sub/repo', ['gl']],
    ['https://github.com.example.org/acme/repo', []],
    ['file:///srv/git/repo.git', []],
    ['', []],
  ])('offers only accounts of the host of %j', (url, expected) => {
    expect(accountsForRemoteUrl(accounts, url).map((a) => a.accountId)).toEqual(expected);
  });
});

describe('linkRemoteAndPublish', () => {
  it('continues to fetch and publish when addRemote succeeded but the remote list refresh timed out', async () => {
    const repo = fakeRepository();
    repo.repository.addRemote.mockImplementationOnce(async (name, url) => {
      repo.remotes.set(name, url);
      return ok({
        data: {
          remoteAdded: true,
          remoteListRefreshed: false,
          refreshError: 'Timed out after 5000ms waiting for remote list refresh',
        },
        cursors: [],
        settled: true,
      }) as never;
    });

    const result = await repo.link(GOOD_URL);

    expect(result).toEqual({ success: true });
    expect(repo.repository.fetchRemote).toHaveBeenCalledWith(undefined, { remote: 'origin' });
    expect(repo.checkout.publishCurrentBranch).toHaveBeenCalledWith(undefined, {
      remote: 'origin',
    });
    expect(repo.remotes.get('origin')).toBe(GOOD_URL);
  });

  it('still rolls back the added remote when fetch fails after a timed-out remote list refresh', async () => {
    const repo = fakeRepository();
    repo.repository.addRemote.mockImplementationOnce(async (name, url) => {
      repo.remotes.set(name, url);
      return ok({
        data: {
          remoteAdded: true,
          remoteListRefreshed: false,
          refreshError: 'Timed out after 5000ms waiting for remote list refresh',
        },
        cursors: [],
        settled: true,
      }) as never;
    });

    const result = await repo.link(BAD_URL);

    expect(result).toMatchObject({ success: false, remoteKept: false });
    expect(repo.repository.removeRemote).toHaveBeenCalledWith('origin');
    expect([...repo.remotes]).toEqual([]);
  });

  it('continues to fetch and publish when an older workspace server returns an empty addRemote result', async () => {
    const repo = fakeRepository();
    repo.repository.addRemote.mockImplementationOnce(async (name, url) => {
      repo.remotes.set(name, url);
      return ok({ data: undefined, cursors: [], settled: true }) as never;
    });

    const result = await repo.link(GOOD_URL);

    expect(result).toEqual({ success: true });
    expect(repo.repository.fetchRemote).toHaveBeenCalledWith(undefined, { remote: 'origin' });
    expect(repo.checkout.publishCurrentBranch).toHaveBeenCalledWith(undefined, {
      remote: 'origin',
    });
  });

  it('reports an unknown remote state when addRemote rejects (e.g. wire timeout)', async () => {
    const repo = fakeRepository();
    repo.repository.addRemote.mockRejectedValueOnce(new Error('Request timed out'));

    const result = await repo.link(GOOD_URL);

    expect(result).toMatchObject({ success: false, remoteKept: true });
    if (result.success) return;
    expect(result.error).toContain('unknown whether it was added');
    expect(repo.repository.fetchRemote).not.toHaveBeenCalled();
  });

  it('removes the remote it added when the fetch fails, so the repository has no remote', async () => {
    const repo = fakeRepository();

    const result = await repo.link(BAD_URL);

    expect(result).toMatchObject({ success: false, remoteKept: false });
    expect(result.success === false && result.error).toMatch(/^Failed to fetch remote:/);
    expect(repo.repository.removeRemote).toHaveBeenCalledWith('origin');
    // The changes panel offers Add Remote while the repository has no remotes.
    expect([...repo.remotes]).toEqual([]);
    expect(repo.checkout.publishCurrentBranch).not.toHaveBeenCalled();
  });

  it('lets a retry with the same URL run as a first attempt', async () => {
    const repo = fakeRepository();

    await repo.link(BAD_URL);
    const retry = await repo.link(BAD_URL);

    expect(repo.repository.addRemote).toHaveBeenCalledTimes(2);
    expect(retry).toMatchObject({ success: false, remoteKept: false });
    expect(retry.success === false && retry.error).not.toMatch(/already exists/);
    expect([...repo.remotes]).toEqual([]);
  });

  it('links and publishes when the retry uses a corrected URL', async () => {
    const repo = fakeRepository();

    await repo.link(BAD_URL);
    const retry = await repo.link(GOOD_URL);

    expect(retry).toEqual({ success: true });
    expect([...repo.remotes]).toEqual([['origin', GOOD_URL]]);
    expect(repo.checkout.publishCurrentBranch).toHaveBeenCalledTimes(1);
    expect(repo.repository.refreshRemote).toHaveBeenCalled();
  });

  it('removes the remote it added when the publish fails', async () => {
    const repo = fakeRepository();
    repo.checkout.publishCurrentBranch.mockResolvedValueOnce(
      err({ type: 'auth_failed', message: 'Permission denied' }) as never
    );

    const result = await repo.link(GOOD_URL);

    expect(result).toMatchObject({ success: false, remoteKept: false });
    expect(result.success === false && result.error).toMatch(/^Failed to publish branch:/);
    expect([...repo.remotes]).toEqual([]);
  });

  it('keeps the remote and reports success when the push went through', async () => {
    // The store reports a pushed branch as success even if a reread after it fails.
    const repo = fakeRepository();

    const result = await repo.link(GOOD_URL);

    expect(result).toEqual({ success: true });
    expect(repo.repository.removeRemote).not.toHaveBeenCalled();
    expect([...repo.remotes]).toEqual([['origin', GOOD_URL]]);
  });

  it('keeps the remote when the publish outcome is unknown', async () => {
    const repo = fakeRepository();
    repo.checkout.publishCurrentBranch.mockRejectedValueOnce(new Error('connection lost'));

    const result = await repo.link(GOOD_URL);

    expect(result).toMatchObject({ success: false, remoteKept: true, linked: true });
    expect(result.success === false && result.error).toBe(
      'Publishing the branch did not report a result (connection lost), so it is unknown ' +
        `whether it reached the remote. The remote "origin" (${GOOD_URL}) stays configured; ` +
        'check the branch on the remote before publishing again.'
    );
    expect(repo.repository.removeRemote).not.toHaveBeenCalled();
    expect([...repo.remotes]).toEqual([['origin', GOOD_URL]]);
  });

  it('does not fetch, and removes the remote it added, when the dialog goes during the add', async () => {
    const repo = fakeRepository();
    let active = true;
    const add = repo.repository.addRemote.getMockImplementation()!;
    repo.repository.addRemote.mockImplementationOnce(async (name: string, url: string) => {
      const result = await add(name, url);
      active = false;
      return result;
    });

    const result = await repo.link(BAD_URL, 'origin', () => active);

    expect(result).toMatchObject({ success: false, remoteKept: false });
    expect(repo.repository.fetchRemote).not.toHaveBeenCalled();
    expect(repo.repository.removeRemote).toHaveBeenCalledWith('origin');
    expect([...repo.remotes]).toEqual([]);
  });

  it('removes the remote it added when a later step throws', async () => {
    const repo = fakeRepository();
    repo.repository.fetchRemote.mockRejectedValueOnce(new Error('connection lost'));

    const result = await repo.link(GOOD_URL);

    expect(result).toEqual({ success: false, error: 'connection lost', remoteKept: false });
    expect([...repo.remotes]).toEqual([]);
  });

  it('keeps the remote when the publish is rejected because the remote has commits', async () => {
    const repo = fakeRepository();
    repo.checkout.publishCurrentBranch.mockResolvedValueOnce(
      err({ type: 'rejected', message: 'non-fast-forward' }) as never
    );

    const result = await repo.link(GOOD_URL);

    expect(result).toMatchObject({ success: false, remoteKept: true, linked: true });
    expect(repo.repository.removeRemote).not.toHaveBeenCalled();
    expect([...repo.remotes]).toEqual([['origin', GOOD_URL]]);
  });

  it('adds nothing when the dialog has already gone', async () => {
    const repo = fakeRepository();

    const result = await repo.link(GOOD_URL, 'origin', () => false);

    expect(result).toMatchObject({ success: false, remoteKept: false });
    expect(repo.repository.addRemote).not.toHaveBeenCalled();
    expect([...repo.remotes]).toEqual([]);
  });

  it('does not publish, and removes the remote it added, when the dialog goes mid-flow', async () => {
    const repo = fakeRepository();
    let active = true;
    repo.repository.fetchRemote.mockImplementationOnce(async () => {
      active = false;
      return ok(undefined);
    });

    const result = await repo.link(GOOD_URL, 'origin', () => active);

    expect(result).toMatchObject({ success: false, remoteKept: false });
    expect(repo.checkout.publishCurrentBranch).not.toHaveBeenCalled();
    expect([...repo.remotes]).toEqual([]);
  });

  it('never touches a remote that existed before', async () => {
    const repo = fakeRepository({ origin: 'https://example.com/existing.git' });

    const result = await repo.link(BAD_URL);

    expect(result).toEqual({
      success: false,
      error: 'error: remote origin already exists.',
      remoteKept: false,
    });
    expect(repo.repository.removeRemote).not.toHaveBeenCalled();
    expect(repo.repository.fetchRemote).not.toHaveBeenCalled();
    expect([...repo.remotes]).toEqual([['origin', 'https://example.com/existing.git']]);
  });

  it('names the remote left behind when removing it fails', async () => {
    const repo = fakeRepository();
    repo.repository.removeRemote.mockResolvedValueOnce(
      err({ type: 'git_error', message: 'could not lock config file' }) as never
    );

    const result = await repo.link(BAD_URL);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.remoteKept).toBe(true);
    expect(result.error).toMatch(/^Failed to fetch remote:/);
    expect(result.error).toContain(
      `The remote "origin" (${BAD_URL}) that was just added could not be removed (could not lock config file)`
    );
    expect(result.error).toContain('git remote remove origin');
    expect(repo.repository.refreshRemote).toHaveBeenCalled();
  });

  it('names the remote left behind when the workspace server is too old to remove it', async () => {
    const repo = fakeRepository();
    // What the source-control controller answers for a server before protocol 12.3.
    repo.repository.removeRemote.mockResolvedValueOnce(
      err({
        type: 'git_error',
        message:
          'The Emdash workspace server on this machine is too old for this Git action. Update it.',
      }) as never
    );

    const result = await repo.link(BAD_URL);

    expect(result).toMatchObject({ success: false, remoteKept: true });
    if (result.success) return;
    expect(result.error).toContain(
      `The remote "origin" (${BAD_URL}) that was just added could not be removed (The Emdash workspace server on this machine is too old for this Git action. Update it.), so it is still configured`
    );
    expect(result.error).toContain('git remote remove origin');
    expect(result.error).not.toContain('Unknown procedure');
  });

  it('names the remote left behind when removing it throws', async () => {
    const repo = fakeRepository();
    repo.repository.removeRemote.mockRejectedValueOnce(new Error('Runtime unavailable'));

    const result = await repo.link(BAD_URL);

    expect(result).toMatchObject({ success: false, remoteKept: true });
    expect(result.success === false && result.error).toContain(
      'The remote "origin" (https://does-not-resolve.invalid/owner/repo.git) that was just added could not be removed (Runtime unavailable)'
    );
  });
});

describe('ensureForgeRepository', () => {
  const request: ForgeRepositoryRequest = {
    provider: 'github',
    accountId: 'account-1',
    owner: 'octo',
    name: 'repo',
    isPrivate: true,
  };
  const url = 'https://github.com/octo/repo.git';

  it('creates the repository once and reuses it on a retry with the same request', async () => {
    const create = vi.fn(async () => ({ success: true as const, url }));

    const first = await ensureForgeRepository(null, request, create);
    expect(first).toEqual({ success: true, repository: { request, url } });
    if (!first.success) return;

    const retry = await ensureForgeRepository(first.repository, { ...request }, create);

    expect(retry).toEqual({ success: true, repository: { request, url } });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('creates a repository when the request changed since the one it created', async () => {
    const create = vi.fn(async (next: ForgeRepositoryRequest) => ({
      success: true as const,
      url: `https://github.com/octo/${next.name}.git`,
    }));

    const renamed = await ensureForgeRepository(
      { request, url },
      { ...request, name: 'other' },
      create
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(renamed).toMatchObject({
      success: true,
      repository: { url: 'https://github.com/octo/other.git' },
    });
  });

  it('reports a failed creation and a creation without a URL', async () => {
    await expect(
      ensureForgeRepository(null, request, async () => ({ success: false, error: 'name taken' }))
    ).resolves.toEqual({ success: false, error: 'name taken' });
    await expect(
      ensureForgeRepository(null, request, async () => ({ success: true, url: undefined }))
    ).resolves.toEqual({
      success: false,
      error: 'Created repository did not include a remote URL',
    });
  });
});
