import { afterEach, expect, it, vi } from 'vitest';
import {
  createBrowserSessionSnapshot,
  DEFAULT_BROWSER_PROFILE_ID,
  makeBrowserSessionIdentity,
  type BrowserProfile,
} from '@core/primitives/browser/api';
import type { TabHandle } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider';
import { browserSessionStore } from './browser-session-store';
import { BrowserTabResource } from './browser-tab-resource';

const settings = vi.hoisted(() => ({ browser: undefined as unknown }));
vi.mock('@core/features/settings/api/browser/app-settings-client', () => ({
  getAppSettingValueSnapshot: () => settings.browser,
}));
vi.mock('./client', () => ({
  getBrowserClient: async () => ({
    unregisterSession: async () => {},
    events: { subscribe: async () => () => {} },
  }),
}));

const work: BrowserProfile = { id: 'profile-work', name: 'Work' };

afterEach(() => {
  settings.browser = undefined;
  browserSessionStore.clear();
});

/** Restores the tab saved on the Work profile and returns the profile it opened on. */
function restoreSavedTab() {
  const identity = makeBrowserSessionIdentity({
    projectId: 'project-1',
    workspaceId: 'workspace-1',
    taskId: 'task-1',
  });
  const session = createBrowserSessionSnapshot({ identity, profileId: work.id });
  const resource = new BrowserTabResource(
    {
      kind: 'browser',
      tabId: 'tab-1',
      isPreview: false,
      state: { browserId: session.browserId, session },
    },
    {} as TabHandle
  );
  const restored = resource.session;
  resource.dispose();
  return { saved: session, restored };
}

it('restored tab drops a deleted profile', () => {
  settings.browser = { profiles: [] };
  const { saved, restored } = restoreSavedTab();
  expect(restored?.profileId).toBe(DEFAULT_BROWSER_PROFILE_ID);
  expect(restored?.partition).not.toBe(saved.partition);
});

it.each([
  ['the profile still exists', { profiles: [work] }],
  ['the settings are not loaded yet', undefined],
])('restored tab keeps its profile when %s', (_when, browser) => {
  settings.browser = browser;
  const { saved, restored } = restoreSavedTab();
  expect(restored?.profileId).toBe(work.id);
  expect(restored?.partition).toBe(saved.partition);
});
