import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import { DiffTabManager } from './diff-tab-manager';

// ---------------------------------------------------------------------------
// Minimal fakes — no full store stack required.
// ---------------------------------------------------------------------------

function makeFakeResource(
  opts: Partial<{
    path: string;
    diffGroup: 'disk' | 'staged' | 'git' | 'pr';
    prNumber: number;
    tabId: string;
  }> = {}
) {
  const resource = {
    path: portablePath(opts.path ?? 'src/foo.ts'),
    diffGroup: opts.diffGroup ?? 'disk',
    prNumber: opts.prNumber,
    tabId: opts.tabId ?? 'tab-1',
    closeSelf: vi.fn(),
    transition: vi.fn(),
    onActivate: vi.fn(),
    toActiveFile: vi.fn(() => ({
      path: resource.path,
      type: 'disk' as const,
      group: resource.diffGroup,
      originalRef: { kind: 'commit', sha: 'HEAD' } as const,
    })),
  };
  return resource;
}

function makeFakeSession(
  unstagedPaths: string[] = [],
  stagedPaths: string[] = [],
  diffViewSetActiveFile = vi.fn()
) {
  const session = {
    gitCheckout: {
      unstagedFileChanges: observable.array(unstagedPaths.map((p) => ({ path: p, status: 'M' }))),
      stagedFileChanges: observable.array(stagedPaths.map((p) => ({ path: p, status: 'M' }))),
    },
    pr: { pullRequests: [], getFiles: vi.fn(() => ({ data: [] })) },
    diffView: { setActiveFile: diffViewSetActiveFile },
  };
  return session;
}

type FakePr = { identifier: string; url: string; baseRefOid: string; headRefOid: string };
type FakeFileList = { data: { files: { path: string }[] } | null };

const PR_7: FakePr = {
  identifier: '#7',
  url: 'https://github.com/example/repo/pull/7',
  baseRefOid: 'base-1',
  headRefOid: 'head-1',
};

/**
 * Mirrors PrStore: the association is unknown until first derived, and file lists are
 * cached per PR url and commit ids, with no data until their load finishes.
 */
function makeFakePrStore() {
  const association = observable.box<readonly FakePr[] | null>(null, { deep: false });
  const fileLists = new Map<string, FakeFileList>();
  const getFiles = (pr: FakePr): FakeFileList => {
    const key = `${pr.url}\0${pr.baseRefOid}\0${pr.headRefOid}`;
    let list = fileLists.get(key);
    if (!list) {
      list = observable<FakeFileList>({ data: null }, { data: observable.ref });
      fileLists.set(key, list);
    }
    return list;
  };
  return {
    get associationKnown() {
      return association.get() !== null;
    },
    get pullRequests() {
      return association.get() ?? [];
    },
    getFiles,
    associate(pullRequests: readonly FakePr[]) {
      runInAction(() => association.set(pullRequests));
    },
    loadFiles(pr: FakePr, paths: string[]) {
      runInAction(() => {
        getFiles(pr).data = { files: paths.map((path) => ({ path })) };
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DiffTabManager: acquire / release', () => {
  it('tracks resources in the acquired set', () => {
    const manager = new DiffTabManager();
    const r = makeFakeResource();
    manager.acquire(r as never);
    expect(manager['_resources'].has(r as never)).toBe(true);
    manager.release(r as never);
    expect(manager['_resources'].has(r as never)).toBe(false);
  });

  it('dispose clears all resources', () => {
    const manager = new DiffTabManager();
    manager.acquire(makeFakeResource({ tabId: 'a' }) as never);
    manager.acquire(makeFakeResource({ tabId: 'b' }) as never);
    manager.dispose();
    expect(manager['_resources'].size).toBe(0);
  });
});

describe('DiffTabManager: currentDiffView', () => {
  it('returns null before bindSession', () => {
    const manager = new DiffTabManager();
    expect(manager.currentDiffView()).toBeNull();
    manager.dispose();
  });

  it('returns the diffView after bindSession and null after unbindSession', () => {
    const manager = new DiffTabManager();
    const session = makeFakeSession();
    manager.bindSession(session as never);
    expect(manager.currentDiffView()).toBe(session.diffView);
    manager.unbindSession();
    expect(manager.currentDiffView()).toBeNull();
    manager.dispose();
  });
});

describe('DiffTabManager: staleness reconcile', () => {
  let manager: DiffTabManager;

  beforeEach(() => {
    manager = new DiffTabManager();
  });

  it('auto-closes a stale disk resource when its file disappears from both git lists', () => {
    const resource = makeFakeResource({ path: 'src/gone.ts', diffGroup: 'disk' });
    manager.acquire(resource as never);

    // Start with the file present so the reaction is tracking it.
    const session = makeFakeSession(['src/gone.ts'], []);
    manager.bindSession(session as never);

    // Remove the file — reaction fires and sees the resource is now stale.
    runInAction(() => {
      (session.gitCheckout.unstagedFileChanges as ReturnType<typeof observable.array>).replace([]);
    });

    expect(resource.closeSelf).toHaveBeenCalled();
    manager.dispose();
  });

  it('keeps an open disk resource when another changed file appears', () => {
    const resource = makeFakeResource({ path: 'src/open.ts', diffGroup: 'disk' });
    manager.acquire(resource as never);

    const session = makeFakeSession(['src/open.ts'], []);
    manager.bindSession(session as never);

    runInAction(() => {
      (session.gitCheckout.unstagedFileChanges as ReturnType<typeof observable.array>).replace([
        { path: 'src/open.ts', status: 'M' },
        { path: 'src/new.ts', status: 'M' },
      ]);
    });

    expect(resource.closeSelf).not.toHaveBeenCalled();
    manager.dispose();
  });

  it('transitions a disk resource to staged when its file moves to the index', () => {
    const resource = makeFakeResource({ path: 'src/moved.ts', diffGroup: 'disk' });
    manager.acquire(resource as never);

    // Start with file unstaged.
    const session = makeFakeSession(['src/moved.ts'], []);
    manager.bindSession(session as never);

    // Move to staged.
    runInAction(() => {
      (session.gitCheckout.unstagedFileChanges as ReturnType<typeof observable.array>).replace([]);
      (session.gitCheckout.stagedFileChanges as ReturnType<typeof observable.array>).replace([
        { path: 'src/moved.ts', status: 'M' },
      ]);
    });

    expect(resource.transition).toHaveBeenCalledWith('staged', expect.anything(), 'M');
    expect(resource.closeSelf).not.toHaveBeenCalled();
    manager.dispose();
  });

  it('does not close git-group resources regardless of git lists', () => {
    const resource = makeFakeResource({ path: 'src/git.ts', diffGroup: 'git' });
    manager.acquire(resource as never);

    // Empty git lists — git-group should be immune.
    const session = makeFakeSession([], []);
    manager.bindSession(session as never);

    runInAction(() => {
      (session.gitCheckout.unstagedFileChanges as ReturnType<typeof observable.array>).replace([]);
    });

    expect(resource.closeSelf).not.toHaveBeenCalled();
    manager.dispose();
  });

  it('stops the staleness reaction after unbindSession', () => {
    const resource = makeFakeResource({ path: 'src/a.ts', diffGroup: 'disk' });
    manager.acquire(resource as never);

    const session = makeFakeSession(['src/a.ts'], []);
    manager.bindSession(session as never);
    manager.unbindSession();

    // Removing the file after unbind should NOT trigger close.
    runInAction(() => {
      (session.gitCheckout.unstagedFileChanges as ReturnType<typeof observable.array>).replace([]);
    });

    expect(resource.closeSelf).not.toHaveBeenCalled();
    manager.dispose();
  });
});

describe('DiffTabManager: PR tab staleness', () => {
  let manager: DiffTabManager;
  let pr: ReturnType<typeof makeFakePrStore>;
  let session: ReturnType<typeof makeFakeSession>;
  let resource: ReturnType<typeof makeFakeResource>;

  beforeEach(() => {
    manager = new DiffTabManager();
    pr = makeFakePrStore();
    session = makeFakeSession();
    resource = makeFakeResource({ path: 'src/a.ts', diffGroup: 'pr', prNumber: 7 });
    manager.acquire(resource as never);
  });

  afterEach(() => {
    manager.dispose();
  });

  function bind() {
    manager.bindSession({ ...session, pr } as never);
  }

  it('keeps a PR tab while the file list for a new PR head is loading', () => {
    pr.associate([PR_7]);
    pr.loadFiles(PR_7, ['src/a.ts']);
    bind();

    // A push moves the PR head: the file list for the new commit ids starts out empty.
    const pushed = { ...PR_7, headRefOid: 'head-2' };
    pr.associate([pushed]);
    expect(resource.closeSelf).not.toHaveBeenCalled();

    pr.loadFiles(pushed, ['src/a.ts']);
    expect(resource.closeSelf).not.toHaveBeenCalled();
  });

  it('closes a PR tab once the new head file list loads without its file', () => {
    pr.associate([PR_7]);
    pr.loadFiles(PR_7, ['src/a.ts']);
    bind();

    const pushed = { ...PR_7, headRefOid: 'head-2' };
    pr.associate([pushed]);
    pr.loadFiles(pushed, ['src/b.ts']);

    expect(resource.closeSelf).toHaveBeenCalledTimes(1);
  });

  it('keeps a PR tab while its file list is loading and git status changes', () => {
    pr.associate([PR_7]);
    bind();

    runInAction(() => {
      session.gitCheckout.unstagedFileChanges.replace([{ path: 'src/other.ts', status: 'M' }]);
    });

    expect(resource.closeSelf).not.toHaveBeenCalled();
  });

  it('keeps a restored PR tab while the PR association is still unknown', () => {
    bind();

    runInAction(() => {
      session.gitCheckout.unstagedFileChanges.replace([{ path: 'src/other.ts', status: 'M' }]);
    });
    expect(resource.closeSelf).not.toHaveBeenCalled();

    pr.associate([PR_7]);
    pr.loadFiles(PR_7, ['src/a.ts']);
    expect(resource.closeSelf).not.toHaveBeenCalled();
  });

  it('closes a PR tab once its PR is no longer associated with the task', () => {
    pr.associate([PR_7]);
    pr.loadFiles(PR_7, ['src/a.ts']);
    bind();

    pr.associate([]);

    expect(resource.closeSelf).toHaveBeenCalledTimes(1);
  });
});

describe('DiffTabManager: onActivate -> setActiveFile', () => {
  it('resource.onActivate() pushes activeFile to the bound diffView', () => {
    const setActiveFile = vi.fn();
    const manager = new DiffTabManager();
    const resource = makeFakeResource();

    // Simulate what DiffTabResource does: store the manager and call in onActivate.
    const fakeOnActivate = () => {
      manager.currentDiffView()?.setActiveFile(resource.toActiveFile());
    };

    manager.acquire(resource as never);
    const session = makeFakeSession([], [], setActiveFile);
    manager.bindSession(session as never);

    fakeOnActivate();

    expect(setActiveFile).toHaveBeenCalledWith(resource.toActiveFile());
    manager.dispose();
  });

  it('resource.onActivate() is a no-op when no session is bound', () => {
    const setActiveFile = vi.fn();
    const manager = new DiffTabManager();
    const resource = makeFakeResource();

    const fakeOnActivate = () => {
      manager.currentDiffView()?.setActiveFile(resource.toActiveFile());
    };

    manager.acquire(resource as never);
    fakeOnActivate(); // no session bound yet

    expect(setActiveFile).not.toHaveBeenCalled();
    manager.dispose();
  });
});
