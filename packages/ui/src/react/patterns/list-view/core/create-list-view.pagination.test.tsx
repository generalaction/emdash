/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createListView } from './create-list-view';

type VirtualRow = { index: number; start: number; key: number };

// jsdom has no layout, so the real virtualizer renders no rows. Render every row
// (with a stable array per count, like the real virtualizer) so the last row is
// always visible, as when the user has scrolled to the bottom of the list.
vi.mock('@tanstack/react-virtual', () => {
  const rowsByCount = new Map<number, VirtualRow[]>();
  return {
    useVirtualizer: ({ count }: { count: number }) => {
      let rows = rowsByCount.get(count);
      if (!rows) {
        rows = Array.from({ length: count }, (_, index) => ({
          index,
          start: index * 60,
          key: index,
        }));
        rowsByCount.set(count, rows);
      }
      const virtualRows = rows;
      return {
        getVirtualItems: () => virtualRows,
        getTotalSize: () => count * 60,
        scrollToIndex: () => {},
        measureElement: () => {},
      };
    },
  };
});

type Row = { id: string };
type Page = { items: Row[]; nextCursor: string | null };

const MAX_CALLS = 20;

function createFailingSecondPageView() {
  const loadMore = vi.fn<(cursor: string | null, signal: AbortSignal) => Promise<Page>>();
  loadMore.mockImplementation(async (cursor) => {
    if (cursor === null) return { items: [{ id: 'a' }, { id: 'b' }], nextCursor: 'p2' };
    // Stop a runaway retry loop so the test fails instead of hanging.
    if (loadMore.mock.calls.length > MAX_CALLS) return await new Promise<Page>(() => {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    throw new Error('page 2 failed');
  });
  const view = createListView({
    getItemId: (row: Row) => row.id,
    source: { kind: 'sync', items: [] as Row[] },
    pagination: { kind: 'infinite', loadMore },
  });
  return { view, loadMore };
}

function cursorsOf(loadMore: ReturnType<typeof createFailingSecondPageView>['loadMore']) {
  return loadMore.mock.calls.map(([cursor]) => cursor);
}

async function settle(ms = 100): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(cleanup);

describe('createListView pagination', () => {
  it('does not re-request a failed page while the end of the list stays visible', async () => {
    const { view, loadMore } = createFailingSecondPageView();

    render(
      <view.Root>
        <view.List renderItem={(row) => <span>{row.id}</span>} />
      </view.Root>
    );

    await vi.waitFor(() => expect(view.store.status).toBe('error'));
    await settle();

    expect(cursorsOf(loadMore)).toEqual([null, 'p2']);
    expect(screen.getByText('a')).toBeTruthy();

    // A reload clears the failure and starts again from page one.
    await view.store.reload();
    await vi.waitFor(() => expect(view.store.status).toBe('error'));
    await settle();

    expect(cursorsOf(loadMore)).toEqual([null, 'p2', null, 'p2']);
  });

  it('retries a failed page when the caller asks for more explicitly', async () => {
    const { view, loadMore } = createFailingSecondPageView();

    function LoadMoreButton() {
      const { loadMore: requestMore } = view.usePagination();
      return (
        <button type="button" onClick={requestMore}>
          Load more
        </button>
      );
    }

    render(
      <view.Root>
        <view.List renderItem={(row) => <span>{row.id}</span>} />
        <LoadMoreButton />
      </view.Root>
    );

    await vi.waitFor(() => expect(view.store.status).toBe('error'));
    await settle();
    expect(cursorsOf(loadMore)).toEqual([null, 'p2']);

    fireEvent.click(screen.getByText('Load more'));
    await vi.waitFor(() => expect(loadMore).toHaveBeenCalledTimes(3));
    await settle();

    expect(cursorsOf(loadMore)).toEqual([null, 'p2', 'p2']);
  });
});
