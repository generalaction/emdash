import { JSDOM } from 'jsdom';
import React, { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitStatusSection } from './git-status-section';

const mocks = vi.hoisted(() => ({
  headKind: 'branch',
  actions: {
    isPublished: true,
    upstreamGone: false,
    aheadCount: 0,
    behindCount: 0,
    remotesKnown: true,
    remotesLoading: false,
    isFetching: false,
    isPulling: false,
    isPushing: false,
    isPublishing: false,
    fetch: vi.fn(),
    pull: vi.fn(),
    push: vi.fn(),
    publish: vi.fn(),
  },
}));

vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: () => ({}),
  getProjectStore: () => ({}),
  projectDisplayName: () => 'project',
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => ({
    remotes: [{ name: 'origin' }],
    effectiveGitSettings: { pushRemote: { provenance: { kind: 'inferred' } } },
  }),
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskGitCheckoutStore: () => ({ headDisplay: 'feature', headKind: mocks.headKind }),
}));
vi.mock('@core/features/source-control/api/browser/use-git-actions', () => ({
  useGitActions: () => mocks.actions,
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
// Tooltip content only mounts on hover; render it in place so each button's text is readable.
vi.mock('@emdash/ui/react/primitives', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const container = ({ children }: { children: ReactNode }) =>
    React.createElement('div', null, children);
  return {
    ...actual,
    Tooltip: {
      Provider: container,
      Root: ({ children }: { children: ReactNode }) =>
        React.createElement('div', { 'data-tooltip': true }, children),
      Trigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
        render ?? React.createElement('div', null, children),
      Content: container,
    },
  };
});

describe('GitStatusSection push button', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.headKind = 'branch';
    Object.assign(mocks.actions, {
      isPublished: true,
      upstreamGone: false,
      aheadCount: 0,
      isPushing: false,
    });
    dom = new JSDOM('<div id="root"></div>');
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    container = dom.window.document.getElementById('root')!;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    dom.window.close();
  });

  async function renderAction(tooltip: string): Promise<HTMLButtonElement> {
    await act(async () => root.render(React.createElement(GitStatusSection)));
    const action = [...container.querySelectorAll('[data-tooltip]')].find(
      (element) => element.textContent === tooltip
    );
    const button = action?.querySelector('button');
    if (!button) throw new Error(`No button with tooltip: ${tooltip}`);
    return button;
  }

  it('offers to recreate a remote branch that is gone', async () => {
    mocks.actions.upstreamGone = true;
    const button = await renderAction('Push to create the missing remote branch');

    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(mocks.actions.push).toHaveBeenCalledOnce();
    expect(mocks.actions.publish).not.toHaveBeenCalled();
  });

  it('stays disabled while the missing remote branch is being pushed', async () => {
    mocks.actions.upstreamGone = true;
    mocks.actions.isPushing = true;

    expect((await renderAction('Pushing...')).disabled).toBe(true);
  });

  it('has nothing to push when the branch is level with its upstream', async () => {
    expect((await renderAction('Nothing to push')).disabled).toBe(true);
  });

  it('pushes commits that are ahead of the upstream', async () => {
    mocks.actions.aheadCount = 2;

    expect((await renderAction('Push changes')).disabled).toBe(false);
  });

  it('offers no push on a detached head', async () => {
    mocks.headKind = 'detached';
    mocks.actions.isPublished = false;
    await act(async () => root.render(React.createElement(GitStatusSection)));

    expect(container.querySelector('button')).toBeNull();
  });
});
