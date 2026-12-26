import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TabEntry, TabHandle } from './core/tab-provider';
import { createTabRegistry } from './core/tab-provider-registry';
import { PaneLayoutStore } from './pane-layout-store';
import { PaneStore } from './pane-store';

const panes: PaneStore[] = [];
const layouts: PaneLayoutStore[] = [];

afterEach(() => {
  for (const pane of panes.splice(0)) pane.dispose();
  for (const layout of layouts.splice(0)) layout.dispose();
});

function setup(onBeforeClose?: () => boolean | Promise<boolean>) {
  const resources: Array<{ onClose: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> =
    [];
  const handles: TabHandle[] = [];
  const registry = createTabRegistry([
    {
      kind: 'test',
      resourceKey: (state: { id: string }) => state.id,
      initialize: (_entry, handle: TabHandle) => {
        const resource = { onClose: vi.fn(), dispose: vi.fn() };
        resources.push(resource);
        handles.push(handle);
        return resource;
      },
      onBeforeClose,
      dispose() {},
      TabBarItem: () => null,
      TabBarItemDragPreview: () => null,
      TabContent: () => null,
    },
  ]);
  const pane = new PaneStore(registry, { viewId: 'test-view' });
  panes.push(pane);
  pane.open('test', { id: 'first' });
  const tabId = pane.activeTabId;
  if (!tabId) throw new Error('Missing test tab');
  return { pane, resources, handles, tabId };
}

describe('user close lifecycle', () => {
  it('calls onClose once after removing a user-closed tab', () => {
    const { pane, resources, tabId } = setup();
    resources[0].onClose.mockImplementation(() => expect(pane.entries.has(tabId)).toBe(false));
    pane.requestCloseTab(tabId);
    pane.requestCloseTab(tabId);
    expect(resources[0].onClose).toHaveBeenCalledOnce();
    expect(resources[0].dispose).toHaveBeenCalledOnce();
  });

  it('acknowledges tabs explicitly closed through close others', () => {
    const { pane, resources } = setup();
    pane.open('test', { id: 'second' });
    const second = pane.activeTabId;
    if (!second) throw new Error('Missing second tab');
    pane.closeOthers(second);
    expect(resources[0].onClose).toHaveBeenCalledOnce();
    expect(resources[1].onClose).not.toHaveBeenCalled();
  });

  it.each([false, true])('waits for the close veto result: %s', async (proceed) => {
    let confirm: (value: boolean) => void = () => {};
    const confirmation = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const { pane, resources, tabId } = setup(() => confirmation);
    pane.requestCloseTab(tabId);
    expect(resources[0].onClose).not.toHaveBeenCalled();
    expect(resources[0].dispose).not.toHaveBeenCalled();
    confirm(proceed);
    await confirmation;
    expect(resources[0].onClose).toHaveBeenCalledTimes(proceed ? 1 : 0);
    expect(pane.entries.has(tabId)).toBe(!proceed);
  });

  it('does not close or acknowledge a replacement after an older confirmation resolves', async () => {
    let confirm: (value: boolean) => void = () => {};
    const confirmation = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const { pane, resources, tabId } = setup(() => confirmation);
    pane.requestCloseTab(tabId);
    pane.retargetEntry(tabId, { state: { id: 'replacement' } });
    confirm(true);
    await confirmation;
    expect(pane.entries.has(tabId)).toBe(true);
    for (const resource of resources) expect(resource.onClose).not.toHaveBeenCalled();
  });

  it.each(['force', 'handle', 'forced handle'] as const)(
    'does not acknowledge a programmatic close through %s',
    async (operation) => {
      const { pane, resources, handles, tabId } = setup();
      if (operation === 'force') pane.closeTab(tabId);
      else await handles[0].close({ force: operation === 'forced handle' });
      expect(resources[0].onClose).not.toHaveBeenCalled();
      expect(resources[0].dispose).toHaveBeenCalledOnce();
    }
  );
});

describe('after dispose', () => {
  it('releases a tab once when its close is confirmed after dispose', async () => {
    let confirm: (value: boolean) => void = () => {};
    const confirmation = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const { pane, resources, tabId } = setup(() => confirmation);
    pane.requestCloseTab(tabId);
    pane.dispose();
    confirm(true);
    await confirmation;
    expect(resources[0].dispose).toHaveBeenCalledOnce();
    expect(resources[0].onClose).toHaveBeenCalledOnce();
  });

  it.each([
    ['dispose', (pane: PaneStore) => pane.dispose()],
    [
      'retargetEntry',
      (pane: PaneStore) => pane.retargetEntry(pane.tabOrder[0], { state: { id: 'renamed' } }),
    ],
    ['reopenClosedTab', (pane: PaneStore) => pane.reopenClosedTab()],
    ['openWithState', (pane: PaneStore) => pane.openWithState('test', { id: 'late' })],
    ['restoreSnapshot', (pane: PaneStore) => pane.restoreSnapshot(pane.snapshot)],
  ])('%s neither creates a resource nor releases one again', (_name, call) => {
    const { pane, resources } = setup();
    pane.open('test', { id: 'second' });
    pane.closeTab(pane.activeTabId!);
    pane.dispose();

    call(pane);

    expect(resources).toHaveLength(2);
    for (const resource of resources) expect(resource.dispose).toHaveBeenCalledOnce();
  });
});

describe('reopen closed tab', () => {
  function fileRegistry() {
    const init = vi.fn<(path: string) => void>();
    const registry = createTabRegistry([
      {
        kind: 'file',
        mount: 'single',
        resourceKey: (state: { path: string }) => state.path,
        initialize: (entry: TabEntry<{ path: string }>) => {
          init(entry.state.path);
          return { dispose: vi.fn() };
        },
        dispose() {},
        TabBarItem: () => null,
        TabBarItemDragPreview: () => null,
        TabContent: () => null,
      },
    ]);
    return { registry, init };
  }

  function pathsOf(pane: PaneStore): string[] {
    return pane.tabOrder.map((id) => (pane.entries.get(id)!.state as { path: string }).path);
  }

  function initCount(init: ReturnType<typeof fileRegistry>['init'], path: string): number {
    return init.mock.calls.filter(([p]) => p === path).length;
  }

  it('skips a single-mount tab that was opened again in the same pane', () => {
    const { registry, init } = fileRegistry();
    const pane = new PaneStore(registry, { viewId: 'test-view' });
    panes.push(pane);
    pane.open('file', { path: '/w/a.ts' });
    pane.closeActiveTab();
    pane.open('file', { path: '/w/a.ts' });
    const openId = pane.activeTabId;
    pane.reopenClosedTab();
    expect(pathsOf(pane)).toEqual(['/w/a.ts']);
    expect(pane.activeTabId).toBe(openId);
    expect(initCount(init, '/w/a.ts')).toBe(2);
  });

  it('moves on to the next closed tab when the latest one is already open', () => {
    const { registry } = fileRegistry();
    const pane = new PaneStore(registry, { viewId: 'test-view' });
    panes.push(pane);
    pane.open('file', { path: '/w/a.ts' });
    pane.open('file', { path: '/w/b.ts' });
    pane.open('file', { path: '/w/c.ts' });
    const [a, b, c] = pane.tabOrder;
    pane.requestCloseTab(c);
    pane.requestCloseTab(a);
    pane.requestCloseTab(b);
    pane.open('file', { path: '/w/b.ts' });
    pane.reopenClosedTab();
    expect(pathsOf(pane)).toEqual(['/w/a.ts', '/w/b.ts']);
    expect(pane.activeTabId).toBe(a);
    pane.reopenClosedTab();
    expect(pathsOf(pane)).toEqual(['/w/a.ts', '/w/b.ts', '/w/c.ts']);
    expect(pane.activeTabId).toBe(c);
  });

  it('reopens the next closed tab when the latest kind is unregistered', () => {
    const { registry } = fileRegistry();
    const pane = new PaneStore(registry, { viewId: 'test-view' });
    panes.push(pane);
    pane.open('file', { path: '/w/a.ts' });
    const fileId = pane.activeTabId;
    pane.closeActiveTab();
    pane.adoptEntry(
      { kind: 'unregistered', tabId: 'stale', isPreview: false, state: {} },
      { dispose() {} }
    );
    pane.closeTab('stale');

    pane.reopenClosedTab();
    expect(pane.tabOrder).toEqual([fileId]);
    expect(pane.activeTabId).toBe(fileId);
  });

  it('skips a single-mount tab that is now open in another pane', () => {
    const { registry, init } = fileRegistry();
    const layout = new PaneLayoutStore(registry, { viewId: 'test-view' });
    layouts.push(layout);
    layout.open('file', { path: '/w/a.ts' });
    layout.open('file', { path: '/w/b.ts' });
    const paneA = layout.focusedPane;
    const aTabId = paneA.tabOrder[0];
    paneA.requestCloseTab(aTabId);
    const paneBId = layout.insertPane(layout.activePaneId, 'right');
    if (!paneBId) throw new Error('Missing second pane');
    layout.open('file', { path: '/w/a.ts' }, { target: { paneId: paneBId } });
    paneA.reopenClosedTab();
    const allPaths = layout.groups.flatMap((group) => pathsOf(group.pane));
    expect(allPaths.filter((path) => path === '/w/a.ts')).toHaveLength(1);
    expect(pathsOf(paneA)).toEqual(['/w/b.ts']);
    expect(initCount(init, '/w/a.ts')).toBe(2);
  });

  it('still reopens a closed single-mount tab that is not open anywhere', () => {
    const { registry } = fileRegistry();
    const pane = new PaneStore(registry, { viewId: 'test-view' });
    panes.push(pane);
    pane.open('file', { path: '/w/a.ts' });
    const tabId = pane.activeTabId;
    pane.closeActiveTab();
    pane.reopenClosedTab();
    expect(pathsOf(pane)).toEqual(['/w/a.ts']);
    expect(pane.activeTabId).toBe(tabId);
  });
});

describe('tab rename', () => {
  it('passes the new name to the provider, and only offers rename to kinds that have it', () => {
    const rename = vi.fn();
    const kind = (name: string, extra: object = {}) => ({
      kind: name,
      resourceKey: () => name,
      initialize: () => ({ dispose: vi.fn() }),
      dispose() {},
      TabBarItem: () => null,
      TabBarItemDragPreview: () => null,
      TabContent: () => null,
      ...extra,
    });
    const pane = new PaneStore(createTabRegistry([kind('chat', { rename }), kind('diff')]), {
      viewId: 'test-view',
    });
    panes.push(pane);
    pane.openKind('chat', {});
    const chat = pane.resolvedTabs[0]!;
    expect(pane.canRenameActiveTab()).toBe(true);

    pane.commitRename(chat.tabId, 'New name');
    expect(rename).toHaveBeenCalledExactlyOnceWith(chat.resource, 'New name');

    pane.openKind('diff', {});
    expect(pane.canRenameActiveTab()).toBe(false);
  });
});
