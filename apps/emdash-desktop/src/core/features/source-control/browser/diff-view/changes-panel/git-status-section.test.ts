import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { JSDOM } from 'jsdom';
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitStatusSection } from './git-status-section';

const mocks = vi.hoisted(() => ({
  checkout: {
    headDisplay: 'feature',
    headKind: 'branch',
    isPublished: true,
    remotesKnown: true,
    remotesLoading: false,
    aheadCount: 0,
    behindCount: 0,
    upstreamGone: false,
  },
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const container = ({ children }: { children?: ReactNode }) =>
    React.createElement('div', null, children);
  return {
    ...actual,
    // Render each tooltip inline, after its trigger, so its text is readable without hovering.
    Tooltip: {
      Provider: container,
      Root: container,
      Trigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
        render ?? children,
      Content: ({ children }: { children?: ReactNode }) =>
        React.createElement('div', { role: 'tooltip' }, children),
    },
  };
});
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: () => ({ project: { type: 'local' } }),
  getProjectStore: () => ({}),
  projectDisplayName: () => 'app',
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({
    remotes: [{ name: 'origin', url: 'https://github.com/acme/app' }],
    effectiveGitSettings: { pushRemote: { provenance: { kind: 'inferred' } } },
  }),
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskGitCheckoutStore: () => mocks.checkout,
}));
vi.mock('@core/features/tasks/api/browser/task-state/task-selectors', () => ({
  getTaskStore: () => ({ workspaceId: 'workspace' }),
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project', taskId: 'task' }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => vi.fn() }));
vi.mock('@core/manifests/browser/project-availability-ui', () => ({
  projectAvailabilityUi: { getLiveActionDisabledReason: () => null },
}));

describe('GitStatusSection push button', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    mocks.checkout.aheadCount = 0;
    mocks.checkout.upstreamGone = false;
    dom = new JSDOM('<div id="root"></div>');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    container = dom.window.document.getElementById('root')!;
    root = createRoot(container);
    queryClient = new QueryClient();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    vi.unstubAllGlobals();
    dom.window.close();
  });

  async function render() {
    await act(async () =>
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(GitStatusSection)
        )
      )
    );
  }

  function pushControl() {
    const tooltip = [...container.querySelectorAll('[role="tooltip"]')].find((element) =>
      /push/i.test(element.textContent ?? '')
    );
    const button = tooltip?.parentElement?.querySelector('button');
    if (!tooltip || !button) throw new Error('Push button not found');
    return { button, tooltip: tooltip.textContent };
  }

  it('disables Push when a published branch has nothing ahead of its upstream', async () => {
    await render();
    expect(pushControl().tooltip).toBe('Nothing to push');
    expect(pushControl().button.disabled).toBe(true);
  });

  it('enables Push when a published branch is ahead of its upstream', async () => {
    mocks.checkout.aheadCount = 2;
    await render();
    expect(pushControl().tooltip).toBe('Push changes');
    expect(pushControl().button.disabled).toBe(false);
  });

  it('enables Push when the upstream branch of a published branch is gone', async () => {
    // The remote branch was deleted and pruned, so there is no ahead count to go by.
    mocks.checkout.upstreamGone = true;
    await render();
    expect(pushControl().tooltip).toBe('Push to create the missing remote branch');
    expect(pushControl().button.disabled).toBe(false);
  });
});
