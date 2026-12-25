import type { GitChange } from '@emdash/core/runtimes/git/api';
import { toast } from '@emdash/ui/react/primitives';
import { observable } from 'mobx';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { StagedSectionBody } from './staged-section';

const state = vi.hoisted(() => ({
  git: {
    stagedFileChanges: [] as unknown[],
    unstageAllFiles: vi.fn(),
    unstageFiles: vi.fn(),
  },
  changesView: { stagedSelection: new Set<string>(), removeStagedSelection: vi.fn() },
}));

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ get: () => state.git, path: '/repo' }),
  useTaskComposition: () => ({
    activePane: { activeResourceOfKind: () => undefined, open: vi.fn() },
    diffView: { changesView: state.changesView },
  }),
}));
vi.mock('./hooks/use-changes-view-mode', () => ({
  useChangesViewMode: () => ({ mode: 'flat' }),
}));
vi.mock('./hooks/use-prefetch-diff-models', () => ({ usePrefetchDiffModels: () => vi.fn() }));
vi.mock('./components/commit-card', () => ({ CommitCard: () => null }));
vi.mock('./components/changes-list-or-tree', () => ({
  ChangesListOrTree: ({ changes }: { changes: GitChange[] }) =>
    changes.map((change) => change.path).join(','),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  state.git.stagedFileChanges = [{ path: 'a.ts', status: 'modified' }];
  state.git.unstageAllFiles.mockReset().mockResolvedValue({ success: true });
  state.git.unstageFiles.mockReset().mockResolvedValue({ success: true });
  state.changesView.stagedSelection = observable.set<string>();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  root.unmount();
  host.remove();
});

it('shows Unstage all with no selection', async () => {
  root.render(<StagedSectionBody />);
  const unstageAll = page.getByTitle('Unstage all files');
  await expect.element(unstageAll).toBeVisible();

  await unstageAll.click();
  expect(state.git.unstageAllFiles).toHaveBeenCalledOnce();
});

it('offers only the selected files while there is a selection', async () => {
  state.changesView.stagedSelection.add('a.ts');
  root.render(<StagedSectionBody />);
  const unstage = page.getByTitle('Unstage selected files');
  await expect.element(unstage).toBeVisible();
  expect(host.querySelector('[title="Unstage all files"]')).toBeNull();

  await unstage.click();
  expect(state.git.unstageFiles).toHaveBeenCalledExactlyOnceWith(['a.ts']);
  await vi.waitFor(() =>
    expect(state.changesView.removeStagedSelection).toHaveBeenCalledWith(['a.ts'])
  );
});

it('shows an error and keeps the selection when unstaging rejects', async () => {
  const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
  state.changesView.removeStagedSelection.mockClear();
  state.git.unstageFiles.mockRejectedValue(new Error('host disconnected'));
  state.changesView.stagedSelection.add('a.ts');
  root.render(<StagedSectionBody />);

  await page.getByTitle('Unstage selected files').click();

  await vi.waitFor(() =>
    expect(toastError).toHaveBeenCalledExactlyOnceWith(
      'Failed to unstage changes: host disconnected'
    )
  );
  expect(state.changesView.removeStagedSelection).not.toHaveBeenCalled();
  toastError.mockRestore();
});

it('shows no actions when nothing is staged', async () => {
  state.git.stagedFileChanges = [];
  root.render(<StagedSectionBody />);
  await expect.element(page.getByText('Nothing staged')).toBeVisible();
  expect(host.querySelector('button')).toBeNull();
});
