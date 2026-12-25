/** @vitest-environment jsdom */

import { err, ok, type Result } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { deferred } from '@emdash/shared/testing';
import { WireError } from '@emdash/wire/rpc';
import { cell, optimistic, observe } from '@emdash/wire/state';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { observable, runInAction } from 'mobx';
import { createElement, Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type PrStore } from '@core/features/source-control/api/browser/stores/pr-store';
import { portablePath } from '@core/primitives/desktop-runtime/api';
import { reduceStageAll, type CheckoutChangesState } from '../../../stores/checkout-changes-state';
import { type GitCheckoutStore } from '../../../stores/git-checkout-store';
import { ChangesViewStore, type ExpandedSections } from '../../stores/changes-view-store';
import { StagedSectionBody } from '../staged-section';
import { UnstagedSectionBody } from '../unstaged-section';
import { CommitCard } from './commit-card';

const mocks = vi.hoisted(() => ({
  taskView: null as unknown,
  git: null as unknown,
  toastError: vi.fn(),
  openModal: vi.fn(),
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
  getGitRepositoryStore: () => ({
    providerRepository: { capabilities: { pullRequests: true } },
    pullRequestRepositoryUrl: 'fixture',
  }),
}));
vi.mock('@core/features/source-control/api/browser/stores/task-source-control-selectors', () => ({
  getTaskGitCheckoutStore: () => ({ branchName: 'test' }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => mocks.openModal,
}));
vi.mock('../../pane-selectors', () => ({ activeDiffResource: () => null }));
vi.mock('../hooks/use-prefetch-diff-models', () => ({ usePrefetchDiffModels: () => vi.fn() }));
vi.mock('../hooks/use-changes-view-mode', () => ({
  useChangesViewMode: () => ({ mode: 'flat' }),
}));
vi.mock('./changes-list-or-tree', () => ({
  ChangesListOrTree: () => null,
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

describe('commit draft across section changes', () => {
  const file = {
    path: portablePath('notes.txt'),
    status: 'modified' as const,
    additions: 1,
    deletions: 0,
  };
  const changed = { staged: [], unstaged: [file] };
  const staged = { staged: [file], unstaged: [] };
  const title = '  Update notes  ';
  const description = '  First line\n\nSecond line  ';
  type Reply = Result<void, { type: string }>;
  const disposers: (() => void)[] = [];

  function task(action: string, initial: CheckoutChangesState = changed) {
    const key = disposers.length; // Remount the sections on task switches.
    const scope = createScope({ label: 'commit-card' });
    const base = cell(initial);
    const view = optimistic(base);
    const files = observable.box(initial);
    observe(view, ({ value }) => runInAction(() => files.set(value ?? initial)), { scope });
    const stage = deferred<Reply>();
    const commit = deferred<Reply>();
    const git = {
      ...createGit(true),
      get stagedFileChanges() {
        return files.get().staged;
      },
      get unstagedFileChanges() {
        return files.get().unstaged;
      },
      stageAllFiles: vi.fn(() =>
        view.run(
          async () => {
            const result = await stage.promise;
            if (result.success) base.set(staged);
            return { result, settled: Promise.resolve() };
          },
          {},
          reduceStageAll
        )
      ),
      commit: vi.fn((_message: string) => commit.promise),
    };
    const changesView = new ChangesViewStore(
      git as unknown as GitCheckoutStore,
      { pullRequests: [] } as unknown as PrStore,
      { value: undefined, set: vi.fn() }
    );
    disposers.push(() => {
      changesView.dispose();
      void scope.dispose();
    });
    return {
      git,
      stage,
      commit,
      base,
      show() {
        mocks.git = git;
        mocks.taskView = { diffView: { changesView, effectiveCommitAction: action } };
        return createElement(
          Fragment,
          { key },
          createElement(UnstagedSectionBody),
          createElement(StagedSectionBody)
        );
      },
    };
  }

  const message = () => screen.getByPlaceholderText<HTMLInputElement>('Commit message');
  const body = () => screen.getByPlaceholderText<HTMLTextAreaElement>('Description');
  function edit(text = title) {
    fireEvent.change(message(), { target: { value: text } });
    fireEvent.change(body(), { target: { value: description } });
  }
  const click = async (name: string) =>
    act(async () => {
      fireEvent.click(screen.getByRole('button', { name }));
    });

  afterEach(() => {
    cleanup();
    for (const dispose of disposers.splice(0)) dispose();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it.each([
    ['commit', 'Commit', 'rollback'],
    ['commit-push', 'Commit & Push', 'reject'],
    ['commit-pr', 'Commit & Create PR', 'result'],
  ])('retains the draft for %s (%s, %s)', async (action, label, failure) => {
    const a = task(action);
    render(a.show());
    edit();
    const original = message();
    await click(label);
    const replacement = message();
    expect(replacement).not.toBe(original);
    expect(a.git.stagedFileChanges).toHaveLength(1);
    expect.soft(replacement.disabled).toBe(true);
    expect.soft(body().disabled).toBe(true);
    expect.soft(screen.queryByRole('button', { name: label })).toBeNull();
    await act(async () => {
      if (failure === 'rollback') a.stage.resolve(err({ type: 'refused' }));
      else a.stage.resolve(ok());
    });
    if (failure === 'rollback') {
      expect(message()).not.toBe(replacement);
      expect(a.git.unstagedFileChanges).toHaveLength(1);
      expect(a.git.commit).not.toHaveBeenCalled();
    } else {
      expect(a.git.commit.mock.calls).toEqual([[title + '\n\n' + description]]);
      await act(async () => {
        if (failure === 'reject') a.commit.reject(new Error('refused'));
        else a.commit.resolve(err({ type: 'refused' }));
      });
    }
    expect(message().value).toBe(title);
    expect(body().value).toBe(description);
    expect(message().disabled).toBe(false);
    expect(screen.getByRole('button', { name: label })).toBeTruthy();
    expect(a.git.stageAllFiles).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    const step = failure === 'rollback' ? 'stage' : 'commit';
    expect(mocks.toastError.mock.calls[0][0].trim()).toBe(`Failed to ${step} changes: refused`);
    expect(a.git.push).not.toHaveBeenCalled();
    expect(mocks.openModal).not.toHaveBeenCalled();
  });

  it('keeps a remounted card busy and clears only the confirmed draft even when push fails', async () => {
    vi.useFakeTimers();
    const a = task('commit-push');
    const b = task('commit', staged);
    const panel = render(a.show());
    edit();
    await click('Commit & Push');
    await act(async () => a.stage.resolve(ok()));
    panel.rerender(b.show());
    expect(message().value).toBe('');
    edit('second task');
    panel.rerender(a.show());
    expect(message().disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Commit & Push' })).toBeNull();
    panel.rerender(b.show());
    a.git.push.mockRejectedValueOnce(new Error('offline'));
    await act(async () => a.commit.resolve(ok()));
    panel.rerender(a.show());
    expect(message().value).toBe('');
    expect(body().value).toBe('');
    panel.rerender(b.show());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(message().value).toBe('second task');
    expect(body().value).toBe(description);
    expect(b.git.commit).not.toHaveBeenCalled();
    expect(a.git.commit).toHaveBeenCalledTimes(1);
    expect(mocks.toastError.mock.calls).toEqual([['Failed to push: offline']]);
    await act(async () => a.base.set(changed));
    panel.rerender(a.show());
    expect(message().value).toBe('');
    expect(body().value).toBe('');
    edit('next draft');
    await act(async () => a.base.set(staged));
    expect(message().value).toBe('next draft');
  });
});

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

  // The store rejects, instead of returning an error result, when the Wire call itself
  // fails: the call deadline passes or the connection drops.
  describe('when a git call throws', () => {
    function selectAction(action: 'commit' | 'commit-push') {
      mocks.taskView = {
        diffView: { changesView, effectiveCommitAction: action, setCommitAction: vi.fn() },
        prStore: null,
      };
    }

    async function typeDraftAndClick(label: string) {
      fireEvent.change(screen.getByPlaceholderText('Commit message'), {
        target: { value: 'feat: ship it' },
      });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: label })));
    }

    function expectIdleWithDraft(label: string) {
      expect(screen.queryByText('Committing…')).toBeNull();
      expect(screen.getByRole('button', { name: label })).toBeTruthy();
      const message = screen.getByPlaceholderText<HTMLInputElement>('Commit message');
      expect(message.disabled).toBe(false);
      expect(message.value).toBe('feat: ship it');
    }

    it.each([
      ['Commit', 'commit'],
      ['Commit & Push', 'commit-push'],
    ] as const)(
      '%s returns to idle and keeps the draft when the commit throws',
      async (label, action) => {
        setup(true);
        selectAction(action);
        git.commit.mockRejectedValueOnce(
          new WireError('TIMEOUT', "Wire call 'checkout.model.commit' timed out after 30000ms")
        );
        render(createElement(CommitCard));
        await typeDraftAndClick(label);

        expectIdleWithDraft(label);
        expect(mocks.toastError.mock.calls).toEqual([
          ["Failed to commit changes: Wire call 'checkout.model.commit' timed out after 30000ms"],
        ]);
        expect(git.push).not.toHaveBeenCalled();
      }
    );

    it('returns to idle and reports a push failure when the push throws', async () => {
      setup(true);
      git.push.mockRejectedValueOnce(new WireError('DISCONNECTED', 'Wire transport disconnected'));
      await commitAndPush();

      expect(screen.queryByText('Pushing…')).toBeNull();
      expect(screen.getByRole('button', { name: 'Commit & Push' })).toBeTruthy();
      expect(mocks.toastError.mock.calls).toEqual([
        ['Failed to push: Wire transport disconnected'],
      ]);
    });

    it('returns to idle and keeps the draft when auto-staging throws', async () => {
      setup(true);
      const stageAllFiles = vi.fn(async () => {
        throw new Error('Git checkout changes are unavailable');
      });
      mocks.git = { ...git, stageAllFiles };
      render(createElement(CommitCard, { autoStage: true }));
      await typeDraftAndClick('Commit & Push');

      expect(stageAllFiles).toHaveBeenCalledTimes(1);
      expectIdleWithDraft('Commit & Push');
      expect(mocks.toastError.mock.calls).toEqual([
        ['Failed to commit changes: Git checkout changes are unavailable'],
      ]);
      expect(git.commit).not.toHaveBeenCalled();
    });
  });
});
