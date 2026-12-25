import { observable } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskTabContext } from '@core/features/workbench/api/browser/tabs/task-tab-context';
import { createTabRegistry } from '@core/primitives/workbench-shell/browser/tabs/core/tab-provider-registry';
import { PaneStore } from '@core/primitives/workbench-shell/browser/tabs/pane-store';
import { terminalTabProvider } from './terminal-tab-provider';

const mocks = vi.hoisted(() => ({ getTerminalManager: vi.fn() }));

vi.mock('@core/features/terminals/api/browser/stores/terminal-registry', () => ({
  terminalRegistry: { get: mocks.getTerminalManager },
}));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: vi.fn(() => undefined) },
}));
vi.mock('./terminal-pty-content', () => ({ TerminalPtyContent: () => null }));

describe('terminal tabs', () => {
  afterEach(() => {
    vi.useRealTimers();
    mocks.getTerminalManager.mockReset();
  });

  it('does not add a deleted terminal back to closed-tab history', async () => {
    vi.useFakeTimers();
    const manager = {
      terminals: observable.map([['terminal-1', { data: { id: 'terminal-1', name: 'Shell' } }]]),
      sessions: observable.map(),
      isLoaded: true,
      hostAccess: undefined,
    };
    mocks.getTerminalManager.mockReturnValue(manager);
    const pane = new PaneStore(createTabRegistry([terminalTabProvider]), {
      viewId: 'task-1',
      projectId: 'project-1',
      taskId: 'task-1',
    } as TaskTabContext);

    try {
      pane.open('terminal', { terminalId: 'terminal-1' });
      const tabId = pane.activeTabId;
      expect(tabId).toBeDefined();
      pane.closeTab(tabId!);
      manager.terminals.delete('terminal-1');

      pane.reopenClosedTab();
      await vi.advanceTimersByTimeAsync(0);
      expect(pane.tabOrder).toEqual([]);

      pane.reopenClosedTab();
      expect(pane.tabOrder).toEqual([]);
    } finally {
      pane.dispose();
    }
  });
});
