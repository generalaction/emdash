import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TabHost } from '@core/primitives/workbench-shell/browser/tabs/core/tab-host';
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

  it('hidden browser tab is inert', () => {
    const tab = (browserId: string, isActive: boolean) => ({
      kind: 'browser',
      tabId: browserId,
      isPreview: false,
      isActive,
      resource: { browserId },
    });
    const host = { resolvedTabs: [tab('shown', true), tab('hidden', false)] };
    const markup = renderToStaticMarkup(
      createElement(browserTabProvider.TabContent, {
        host: host as unknown as TabHost,
        ctx: { viewId: 'task-1' },
      })
    );

    const [shown, hidden] = markup.split('</div>');
    expect(shown).toContain('visibility:visible');
    expect(shown).not.toContain('inert');
    expect(hidden).toContain('visibility:hidden');
    expect(hidden).toContain('inert');
  });
});
