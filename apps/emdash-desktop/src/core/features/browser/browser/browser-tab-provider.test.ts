import { describe, expect, it, vi } from 'vitest';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import { browserTabProvider } from './browser-tab-provider';

const browser = vi.hoisted(() => ({
  unregisterSession: vi.fn(async (_args: { browserId: string }) => {}),
  removeSession: vi.fn(),
  clearBrowser: vi.fn(),
}));
vi.mock('@core/features/browser/api/browser/client', () => ({
  getBrowserClient: async () => ({
    unregisterSession: browser.unregisterSession,
    events: { subscribe: async () => () => {} },
  }),
}));
vi.mock('@core/features/browser/api/browser/browser-session-store', () => ({
  browserSessionStore: {
    getSession: () => ({ browserId: 'b1' }),
    restoreSession: vi.fn(),
    removeSession: browser.removeSession,
  },
}));
vi.mock('@core/features/browser/api/browser/browser-diagnostics-store', () => ({
  browserDiagnosticsStore: { clearBrowser: browser.clearBrowser },
}));
vi.mock('@core/features/browser/browser/browser-pane', () => ({ BrowserPane: () => null }));
vi.mock('./browser-tab-item', () => ({
  BrowserTabBarItem: () => null,
  BrowserTabBarItemDragPreview: () => null,
}));
vi.mock('@core/features/settings/api/browser/app-settings-client', () => ({
  getAppSettingValueSnapshot: () => undefined,
}));

describe('browser tabs', () => {
  it('release their session once when they close', async () => {
    const context = { viewId: 'task-1', projectId: 'project-1', taskId: 'task-1' };
    const pane = new PaneStore(createTabRegistry([browserTabProvider]), context, {
      isViewActive: () => true,
    });
    pane.restoreSnapshot({
      tabs: [{ kind: 'browser', tabId: 't1', isPreview: false, browserId: 'b1', session: {} }],
    });

    pane.requestCloseTab('t1');
    await vi.waitFor(() => expect(browser.unregisterSession).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(browser.unregisterSession.mock.calls).toEqual([[{ browserId: 'b1' }]]);
    expect(browser.removeSession).toHaveBeenCalledTimes(1);
    expect(browser.clearBrowser).toHaveBeenCalledTimes(1);
    pane.dispose();
  });
});
