import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveFile } from '@core/features/tasks/contributions/mementos';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import { commitRef } from '@core/primitives/git/api';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneLayoutStore } from '@core/primitives/workbench-shell/browser/tabs/pane-layout-store';
import { diffTabProvider } from '../diff-tab-provider';
import { DiffTabManager } from './diff-tab-manager';
import type { DiffTabResource } from './diff-tab-resource';

const tabManager = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getDiffTabManagerStore: () => tabManager.current,
  getGitRepositoryStore: () => undefined,
}));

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
      hasData: true,
      statusIssue: undefined as string | undefined,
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

    // An unrelated file leaves the list, so the reaction runs; git-group should be immune.
    const session = makeFakeSession(['src/other.ts'], []);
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

describe('DiffTabManager: unknown git status', () => {
  it.each(['disk', 'staged'] as const)(
    'keeps %s tabs when git status becomes unknown',
    (diffGroup) => {
      const manager = new DiffTabManager();
      const kept = makeFakeResource({ path: 'src/kept.ts', diffGroup, tabId: 'kept' });
      const reverted = makeFakeResource({ path: 'src/reverted.ts', diffGroup, tabId: 'reverted' });
      manager.acquire(kept as never);
      manager.acquire(reverted as never);
      const paths = ['src/kept.ts', 'src/reverted.ts'];
      const session = makeFakeSession(
        diffGroup === 'disk' ? paths : [],
        diffGroup === 'staged' ? paths : []
      );
      session.gitCheckout = observable(session.gitCheckout);
      manager.bindSession(session as never);
      const list =
        diffGroup === 'disk'
          ? session.gitCheckout.unstagedFileChanges
          : session.gitCheckout.stagedFileChanges;

      // A failed status read, like too many changed files, projects to empty lists.
      runInAction(() => {
        session.gitCheckout.statusIssue = 'Git status unavailable';
        list.replace([]);
      });
      expect(kept.closeSelf).not.toHaveBeenCalled();
      expect(reverted.closeSelf).not.toHaveBeenCalled();

      // Once status is known again, only the file that is no longer changed closes.
      runInAction(() => {
        session.gitCheckout.statusIssue = undefined;
        list.replace([{ path: 'src/kept.ts', status: 'M' }]);
      });
      expect(kept.closeSelf).not.toHaveBeenCalled();
      expect(reverted.closeSelf).toHaveBeenCalledOnce();
      manager.dispose();
    }
  );
});

describe('DiffTabManager: tabs that move between disk and staged', () => {
  function setup() {
    const manager = new DiffTabManager();
    tabManager.current = manager;
    const registry = createTabRegistry([diffTabProvider]);
    const context = { viewId: 'task-1', projectId: 'project-1', taskId: 'task-1' };
    const layout = new PaneLayoutStore(registry, context);
    const session = makeFakeSession(['a.ts'], []);
    manager.bindSession(session as never);
    const open = (group: 'disk' | 'staged', target?: { paneId: string }) => {
      const activeFile: ActiveFile = {
        path: portablePath('a.ts'),
        type: group === 'disk' ? 'disk' : 'git',
        group,
        originalRef: commitRef('HEAD'),
      };
      layout.open('diff', { activeFile }, { target });
    };
    const change = { path: 'a.ts', status: 'M' };
    const setStatus = (unstaged: boolean, staged: boolean) =>
      runInAction(() => {
        session.gitCheckout.unstagedFileChanges.replace(unstaged ? [change] : []);
        session.gitCheckout.stagedFileChanges.replace(staged ? [change] : []);
      });
    const groupsOf = (store: typeof layout) =>
      store.groups.map(({ pane }) =>
        pane.resourcesOfKind<DiffTabResource>('diff').map((resource) => resource.diffGroup)
      );
    const dispose = () => {
      layout.dispose();
      manager.dispose();
    };
    return { layout, registry, context, open, setStatus, groupsOf, dispose };
  }

  it('transitioned tab is re-keyed to its new group', () => {
    const h = setup();
    h.open('disk');
    h.setStatus(false, true);
    expect(h.groupsOf(h.layout)).toEqual([['staged']]);

    // The file is edited again after staging: its unstaged diff is a different tab.
    h.setStatus(true, true);
    h.open('disk');
    expect(h.groupsOf(h.layout)).toEqual([['staged', 'disk']]);
    expect(h.layout.focusedPane.activeResourceOfKind<DiffTabResource>('diff')?.diffGroup).toBe(
      'disk'
    );
    h.open('staged');
    expect(h.groupsOf(h.layout)).toEqual([['staged', 'disk']]);
    h.dispose();
  });

  it('a transitioned tab reopens in its new group after a reload', () => {
    const h = setup();
    h.open('disk');
    h.setStatus(false, true);

    const reloaded = new PaneLayoutStore(h.registry, h.context);
    reloaded.restoreSnapshot(h.layout.snapshot);
    expect(h.groupsOf(reloaded)).toEqual([['staged']]);
    reloaded.dispose();
    h.dispose();
  });

  it('closes a transitioned tab whose new group is already open, and shows that one', () => {
    const h = setup();
    h.setStatus(true, true);
    h.open('staged');
    const [staged] = h.layout.focusedPane.tabOrder;
    h.open('disk');

    h.setStatus(false, true);

    expect(h.groupsOf(h.layout)).toEqual([['staged']]);
    expect(h.layout.focusedPane.activeTabId).toBe(staged);
    h.dispose();
  });

  it('finds the already open tab in another pane', () => {
    const h = setup();
    h.setStatus(true, true);
    h.open('staged');
    const first = h.layout.activePaneId;
    const second = h.layout.insertPane(first, 'right');
    if (!second) throw new Error('Missing second pane');
    h.open('disk', { paneId: second });
    expect(h.groupsOf(h.layout)).toEqual([['staged'], ['disk']]);

    h.setStatus(false, true);

    expect(h.groupsOf(h.layout)).toEqual([['staged']]);
    h.dispose();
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
