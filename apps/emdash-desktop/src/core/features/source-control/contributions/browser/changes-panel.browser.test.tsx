import type { CheckoutStatusState, GitChange } from '@emdash/core/runtimes/git/api';
import { cell } from '@emdash/wire/state';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import { GitCheckoutStore } from '../../browser/stores/git-checkout-store';
import { ChangesPanel } from './changes-panel';

const clean = {
  kind: 'ok',
  entries: {},
  summary: { staged: 0, unstaged: 0, conflicted: 0, untracked: 0 },
  operation: 'none',
} as const;
const status = cell<CheckoutStatusState>(clean);
const getChangedFiles = vi.fn().mockResolvedValue({ success: true, data: { files: [] } });
const git = new GitCheckoutStore('project', 'workspace', '/repo');

vi.mock('@emdash/wire/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@emdash/wire/state')>()),
  remote: () =>
    Object.assign(
      () => ({
        states: { status, head: cell({ kind: 'detached', shortHash: 'abc1234' }) },
      }),
      { dispose: vi.fn() }
    ),
}));
vi.mock('../../api/browser/client', () => ({
  getSourceControlClient: async () => ({ checkout: { getChangedFiles } }),
  checkoutSelector: vi.fn(),
  gitFilePath: vi.fn(),
  initializeProjectRepository: vi.fn(),
  inspectProjectPath: vi.fn(),
}));
vi.mock('../../api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: vi.fn(),
}));
vi.mock('@core/features/projects/api/browser/stores/project-selectors', () => ({
  asAvailableProject: vi.fn(),
  getProjectStore: vi.fn(),
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project' }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ get: () => git, workspaceId: 'workspace', path: '/repo' }),
  useTaskComposition: () => ({
    activePane: { activeResourceOfKind: vi.fn() },
    space: { isHydrated: true, handle: () => ({ value: { layouts: {} }, update: vi.fn() }) },
    diffView: {
      changesView: {
        expandedSections: { unstaged: true, staged: false, pullRequests: true },
        unstagedSelection: new Set(),
      },
    },
  }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: vi.fn() }));
vi.mock('../../browser/diff-view/changes-panel/hooks/use-changes-view-mode', () => ({
  useChangesViewMode: () => ({ mode: 'flat' }),
}));
vi.mock('../../browser/diff-view/changes-panel/hooks/use-prefetch-diff-models', () => ({
  usePrefetchDiffModels: vi.fn(),
}));
vi.mock('../../browser/diff-view/changes-panel/components/commit-card', () => ({
  CommitCard: () => null,
}));
vi.mock('../../browser/diff-view/changes-panel/components/changes-list-or-tree', () => ({
  ChangesListOrTree: ({ changes }: { changes: GitChange[] }) =>
    changes.map((c) => c.path).join(','),
}));
vi.mock('../../browser/diff-view/changes-panel/pr-section', () => ({
  PullRequestsSectionHeader: () => 'Pull requests',
  PullRequestsSectionBody: () => 'Open PR',
}));
vi.mock('../../browser/diff-view/changes-panel/git-status-section', () => ({
  GitStatusSection: () => 'Git actions',
}));

it('distinguishes failed checkout status from clean and recovers even if diff metadata fails', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const text = () => host.textContent;
  try {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ChangesPanel />
      </QueryClientProvider>
    );
    git.start();
    await expect.poll(text).toContain('Working tree clean');

    status.set({ kind: 'error', message: 'private /repo/path' });
    await expect.poll(() => git.error).toBe('private /repo/path');
    await expect.poll(text).toContain('Git status unavailable');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Git status unavailable');
    expect(text()).not.toMatch(/Working tree clean|No uncommitted|private|\/repo/);
    expect(text()).toContain('Open PR');
    expect(text()).toContain('Git actions');

    status.set({ kind: 'too-many-files' });
    await expect.poll(text).toContain('Too many files changed to display');
    expect(text()).not.toContain('Working tree clean');

    getChangedFiles.mockResolvedValue({ success: false });
    const path = portablePath('marker.txt');
    status.set({
      ...clean,
      summary: { ...clean.summary, unstaged: 1 },
      entries: { [path]: { path, index: 'unmodified', worktree: 'modified', isConflicted: false } },
    });
    await expect.poll(() => git.error).toBe('Failed to load changed files');
    await expect.poll(text).toContain('marker.txt');
    expect(host.querySelector('button[title="Stage all changes"]:enabled')).toBeTruthy();
    expect(text()).not.toMatch(/unavailable|Too many files|Working tree clean/);
    status.set(clean);
    await expect.poll(text).toContain('Working tree clean');

    // The live state itself fails after startup, keeping its last value.
    status.set(clean, { status: 'error', error: new Error('too large to send') });
    await expect.poll(text).toContain('Git status unavailable');
    expect(text()).not.toContain('Working tree clean');
    status.set(clean, { status: 'live' });
    await expect.poll(text).toContain('Working tree clean');
  } finally {
    root.unmount();
    git.dispose();
    host.remove();
  }
});
