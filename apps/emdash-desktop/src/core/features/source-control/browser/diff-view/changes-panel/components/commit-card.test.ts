/** @vitest-environment jsdom */
import { err, ok } from '@emdash/shared';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type PrStore } from '@core/features/source-control/api/browser/stores/pr-store';
import { type GitCheckoutStore } from '../../../stores/git-checkout-store';
import { ChangesViewStore, type ExpandedSections } from '../../stores/changes-view-store';
import { CommitCard } from './commit-card';

const mocks = vi.hoisted(() => ({
  taskView: null as unknown,
  git: null as unknown,
  toastError: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  toast: { error: mocks.toastError },
}));
vi.mock('@core/features/tasks/contributions/browser/task-view-context', () => ({
  useTaskViewContext: () => ({ projectId: 'project-1', taskId: 'task-1' }),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useTaskComposition: () => mocks.taskView,
  useWorkspace: () => ({ get: () => mocks.git }),
  useWorkspaceId: () => 'workspace-1',
}));
vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => undefined,
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskGitCheckoutStore: () => undefined,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => vi.fn(),
}));

function createGit(isPublished: boolean) {
  return {
    isPublished,
    isLoading: false,
    error: undefined,
    unstagedFileChanges: [],
    stagedFileChanges: [],
    commit: vi.fn(async (_message: string) => ok()),
    // A plain push on a branch without an upstream fails like git does.
    push: vi.fn(async () =>
      isPublished
        ? ok({ output: '' })
        : err({ type: 'no_upstream' as const, message: 'The current branch has no upstream.' })
    ),
    publishCurrentBranch: vi.fn(async () => ok({ output: '' })),
  };
}

describe('CommitCard commit and push', () => {
  let git: ReturnType<typeof createGit>;
  let changesView: ChangesViewStore;

  function setup(isPublished: boolean) {
    git = createGit(isPublished);
    let sections: ExpandedSections | undefined;
    changesView = new ChangesViewStore(
      git as unknown as GitCheckoutStore,
      { pullRequests: [] } as unknown as PrStore,
      {
        get value() {
          return sections;
        },
        set: (next) => {
          sections = next;
        },
      }
    );
    mocks.git = git;
    mocks.taskView = {
      diffView: { changesView, effectiveCommitAction: 'commit-push', setCommitAction: vi.fn() },
      prStore: null,
    };
  }

  async function commitAndPush() {
    render(createElement(CommitCard));
    fireEvent.change(screen.getByPlaceholderText('Commit message'), {
      target: { value: 'feat: ship it' },
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Commit & Push' })));
    // The card pauses on the "committed" state before it pushes.
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(git.commit).toHaveBeenCalledWith('feat: ship it');
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.toastError.mockReset();
  });

  afterEach(() => {
    cleanup();
    changesView.dispose();
    vi.useRealTimers();
  });

  it('publishes an unpublished branch instead of pushing it', async () => {
    setup(false);
    await commitAndPush();
    expect(git.publishCurrentBranch).toHaveBeenCalledTimes(1);
    expect(git.push).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('pushes a branch that already tracks a remote', async () => {
    setup(true);
    await commitAndPush();
    expect(git.push).toHaveBeenCalledTimes(1);
    expect(git.publishCurrentBranch).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
