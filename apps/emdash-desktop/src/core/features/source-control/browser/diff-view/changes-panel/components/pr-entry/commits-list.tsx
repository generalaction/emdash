import type { Commit, GitChange, GitObjectRef } from '@emdash/core/runtimes/git/api';
import { EmptyState } from '@emdash/ui/react/components';
import { Button, RelativeTime } from '@emdash/ui/react/primitives';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useMemo, useRef, useState } from 'react';
import { useTaskViewContext } from '@core/features/tasks/contributions/browser/task-view-context';
import {
  useTaskComposition,
  useWorkspaceId,
} from '@core/features/workbench/api/browser/task-composition-context';
import type { ChangesListViewMode } from '@core/primitives/app-settings/api';
import { commitRef, refsEqual } from '@core/primitives/git/api';
import { cn } from '@core/primitives/styling/browser/cn';
import { activeDiffEntry } from '../../../pane-selectors';
import { usePrefetchDiffModels } from '../../hooks/use-prefetch-diff-models';
import { ChangesListItem } from '../changes-list-item';
import { NestedChangesTree } from '../nested-changes-tree';
import { useCommitFiles } from './use-commit-files';
import { type CommitRange, useCommits } from './use-commits';

const ESTIMATED_COMMIT_ROW_HEIGHT = 43;
const COMMIT_ROW_GAP = 4;

const DEFAULT_EMPTY_STATE = {
  label: 'No commits',
  description: 'No commits available',
};

type CommitListEmptyState = {
  label: string;
  description: string;
};

type ExpandedCommitState = {
  rangeIdentity: string;
  hashes: ReadonlySet<string>;
};

const EMPTY_EXPANDED_HASHES: ReadonlySet<string> = new Set();

function commitRangeIdentity(range: CommitRange | undefined): string {
  if (!range) return 'none';
  return `${range.source}:${range.baseRefOid}:${range.headRefOid}`;
}

export const CommitRangeCommitsList = observer(function CommitRangeCommitsList({
  range,
  emptyState = DEFAULT_EMPTY_STATE,
  viewMode = 'flat',
}: {
  range: CommitRange | undefined;
  emptyState?: CommitListEmptyState;
  viewMode?: ChangesListViewMode;
}) {
  const { projectId } = useTaskViewContext();
  const workspaceId = useWorkspaceId();
  const rangeIdentity = commitRangeIdentity(range);
  const [expanded, setExpanded] = useState<ExpandedCommitState>(() => ({
    rangeIdentity,
    hashes: new Set(),
  }));
  const {
    data,
    error,
    isError,
    isPending,
    isRefetching,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    refetch,
  } = useCommits(projectId, workspaceId, range);

  const commits = data?.pages.flatMap((page) => page.commits) ?? [];
  const expandedHashes =
    expanded.rangeIdentity === rangeIdentity ? expanded.hashes : EMPTY_EXPANDED_HASHES;
  const parentRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: commits.length,
    estimateSize: () => ESTIMATED_COMMIT_ROW_HEIGHT,
    gap: COMMIT_ROW_GAP,
    getItemKey: (index) => commits[index]?.hash ?? index,
    getScrollElement: () => parentRef.current,
    overscan: 5,
  });

  if (isError && commits.length === 0) {
    return (
      <CommitLoadError
        message={error instanceof Error ? error.message : String(error)}
        onRetry={() => void refetch()}
        isRetrying={isRefetching}
      />
    );
  }

  if (isPending) {
    return <div className="px-6 py-2 text-xs text-foreground-passive">Loading commits…</div>;
  }

  const toggleExpanded = (hash: string) => {
    setExpanded((current) => {
      const currentHashes =
        current.rangeIdentity === rangeIdentity ? current.hashes : EMPTY_EXPANDED_HASHES;
      const next = new Set(currentHashes);
      if (next.has(hash)) {
        next.delete(hash);
      } else {
        next.add(hash);
      }
      return { rangeIdentity, hashes: next };
    });
  };

  if (commits.length === 0 && !isFetchingNextPage) {
    return <EmptyState label={emptyState.label} description={emptyState.description} />;
  }

  return (
    <div ref={parentRef} className="h-full overflow-x-hidden overflow-y-auto py-2">
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((virtualItem) => {
          const commit = commits[virtualItem.index]!;
          return (
            <div
              key={virtualItem.key}
              data-index={virtualItem.index}
              ref={virtualizer.measureElement}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualItem.start}px)`,
              }}
            >
              <CommitItem
                commit={commit}
                isExpanded={expandedHashes.has(commit.hash)}
                isFirst={virtualItem.index === 0}
                isLast={virtualItem.index === commits.length - 1}
                onToggleExpanded={() => toggleExpanded(commit.hash)}
                viewMode={viewMode}
              />
            </div>
          );
        })}
      </div>
      {hasNextPage && !isError && (
        <div className="flex justify-center py-2">
          <button
            className="hover:bg-surface-raised rounded-md px-3 py-1 text-xs text-foreground-muted transition-colors hover:text-foreground"
            onClick={() => void fetchNextPage()}
            disabled={isFetchingNextPage}
          >
            {isFetchingNextPage ? 'Loading...' : 'Load more'}
          </button>
        </div>
      )}
      {isError && commits.length > 0 && (
        <CommitLoadError
          message={error instanceof Error ? error.message : String(error)}
          onRetry={() => void fetchNextPage()}
          isRetrying={isFetchingNextPage}
        />
      )}
    </div>
  );
});

function CommitLoadError({
  message,
  onRetry,
  isRetrying,
}: {
  message: string;
  onRetry: () => void;
  isRetrying: boolean;
}) {
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 px-6 py-2 text-xs text-foreground-passive"
    >
      <span className="min-w-0 flex-1 break-words">{message}</span>
      <Button variant="ghost" size="xs" type="button" onClick={onRetry} disabled={isRetrying}>
        {isRetrying ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  );
}

function CommitItem({
  commit,
  isExpanded,
  isFirst,
  isLast,
  onToggleExpanded,
  viewMode,
}: {
  commit: Commit;
  isExpanded: boolean;
  isFirst: boolean;
  isLast: boolean;
  onToggleExpanded: () => void;
  viewMode: ChangesListViewMode;
}) {
  const shortHash = commit.hash.slice(0, 7);

  return (
    <div className="flex items-stretch">
      <div className="relative w-3.5 shrink-0">
        <div
          className={cn(
            'absolute left-1/2 top-0 h-[19px] w-px -translate-x-1/2 bg-border',
            isFirst && 'invisible'
          )}
        />
        <div className="absolute top-[19px] left-1/2 size-1.5 -translate-x-1/2 rounded-full bg-foreground-passive" />
        <div
          className={cn(
            'absolute bottom-0 left-1/2 top-[25px] w-px -translate-x-1/2 bg-border',
            isLast && 'invisible'
          )}
        />
      </div>
      <div className="min-w-0 flex-1">
        <button
          className={cn(
            'group flex w-full rounded-md px-1.5 py-1 text-left hover:bg-background-1',
            isExpanded && 'bg-background-1'
          )}
          onClick={onToggleExpanded}
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm">{commit.subject}</span>
            <span className="flex min-w-0 items-center gap-1 text-xs text-foreground-muted">
              <span className="min-w-0 truncate font-medium">{commit.author}</span>
              {'·'}
              <RelativeTime compact value={commit.date} className="text-foreground-muted" />
              {'·'}
              <span className="font-mono text-foreground-passive">{shortHash}</span>
              {isExpanded ? (
                <ChevronDown className="size-3.5 shrink-0 text-foreground-muted" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 text-foreground-muted" />
              )}
            </span>
          </span>
        </button>
        {isExpanded && <CommitFilesList commit={commit} viewMode={viewMode} />}
      </div>
    </div>
  );
}

const parentShaForCommit = (commit: Commit): string | null => commit.parents[0] ?? null;

const parentRefForCommit = (commit: Commit): GitObjectRef =>
  commitRef(parentShaForCommit(commit) ?? `${commit.hash}^`);

const commitRefForCommit = (commit: Commit): GitObjectRef => commitRef(commit.hash);

const refsMatch = (left: GitObjectRef | undefined, right: GitObjectRef): boolean =>
  left !== undefined && refsEqual(left, right);

const CommitFilesList = observer(function CommitFilesList({
  commit,
  viewMode,
}: {
  commit: Commit;
  viewMode: ChangesListViewMode;
}) {
  const { projectId } = useTaskViewContext();
  const workspaceId = useWorkspaceId();
  const taskView = useTaskComposition();
  const originalRef = useMemo(() => parentRefForCommit(commit), [commit]);
  const modifiedRef = useMemo(() => commitRefForCommit(commit), [commit]);
  const originalSha = useMemo(() => parentShaForCommit(commit), [commit]);
  const filesQuery = useCommitFiles(projectId, workspaceId, commit.hash, true);
  const prefetchDiff = usePrefetchDiffModels('git', originalRef, modifiedRef);

  const _activeDiff = activeDiffEntry(taskView.activePane);
  const activePath =
    _activeDiff?.diffGroup === 'git' &&
    refsEqual(_activeDiff.originalRef, originalRef) &&
    refsMatch(_activeDiff.modifiedRef, modifiedRef)
      ? _activeDiff.path
      : undefined;

  const openPreview = (change: GitChange) => {
    taskView.activePane.open(
      'diff',
      {
        activeFile: {
          path: change.path,
          type: 'git',
          group: 'git',
          originalRef,
          modifiedRef,
          commitOriginalSha: originalSha,
          commitModifiedSha: commit.hash,
        },
        status: change.status,
      },
      { preview: true }
    );
  };

  const openDiff = (change: GitChange) => {
    taskView.activePane.open(
      'diff',
      {
        activeFile: {
          path: change.path,
          type: 'git',
          group: 'git',
          originalRef,
          modifiedRef,
          commitOriginalSha: originalSha,
          commitModifiedSha: commit.hash,
        },
        status: change.status,
      },
      { preview: false }
    );
  };

  if (filesQuery.isLoading) {
    return <div className="px-6 py-2 text-xs text-foreground-passive">Loading files...</div>;
  }

  if (filesQuery.isError) {
    return <div className="px-6 py-2 text-xs text-foreground-passive">Unable to load files</div>;
  }

  const files = filesQuery.data ?? [];
  if (files.length === 0) {
    return <div className="px-6 py-2 text-xs text-foreground-passive">No file changes</div>;
  }

  return (
    <div className="pr-1 pb-1 pl-5">
      {viewMode === 'tree' ? (
        <NestedChangesTree
          changes={files}
          activePath={activePath}
          onSelectChange={openPreview}
          onDoubleClickChange={openDiff}
          onPrefetch={(change) => prefetchDiff(change.path)}
        />
      ) : (
        <div className="flex flex-col gap-0.5">
          {files.map((change) => (
            <ChangesListItem
              key={change.path}
              change={change}
              isActive={change.path === activePath}
              className="h-7"
              onClick={() => openPreview(change)}
              onDoubleClick={() => openDiff(change)}
              onMouseEnter={() => prefetchDiff(change.path)}
            />
          ))}
        </div>
      )}
    </div>
  );
});
