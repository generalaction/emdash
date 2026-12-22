/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileTree } from './file-tree';
import type { ChildrenById, FileTreeNode } from './file-tree-utils';

// Virtualization is exercised in the browser; here every row renders so jsdom
// tests cover the tree's selection wiring, not measurement.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: () => number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        size: estimateSize(),
        start: index * estimateSize(),
      })),
    getTotalSize: () => count * estimateSize(),
    scrollToIndex: () => {},
  }),
}));

afterEach(cleanup);

function node(relative: string, type: FileTreeNode['type'] = 'file'): FileTreeNode {
  const segments = relative.split('/');
  const parent = segments.slice(0, -1).join('/');
  return {
    id: relative,
    path: `/repo/${relative}`,
    name: segments[segments.length - 1] ?? relative,
    type,
    parentId: parent || null,
    parentPath: `/repo${parent ? `/${parent}` : ''}`,
    depth: segments.length - 1,
  };
}

const FLAT_FILES = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'].map((name) => node(name));
const NO_CHILDREN: ChildrenById = new Map();

// Mirrors the editor host: the reported anchor is fed back as `selectedPath`.
function SelectionHost({
  rootNodes = FLAT_FILES,
  childrenById = NO_CHILDREN,
  expandedPaths,
}: {
  rootNodes?: readonly FileTreeNode[];
  childrenById?: ChildrenById;
  expandedPaths?: ReadonlySet<string>;
}) {
  const [selectedPaths, setSelectedPaths] = React.useState<ReadonlySet<string>>(new Set());
  const [anchorPath, setAnchorPath] = React.useState<string | null>(null);
  return (
    <FileTree
      rootPath="/repo"
      rootNodes={rootNodes}
      childrenById={childrenById}
      expandedPaths={expandedPaths}
      selectedPath={anchorPath}
      selectedPaths={selectedPaths}
      renderHeader={() => null}
      onSelectionChange={(paths, anchor) => {
        setSelectedPaths(new Set(paths));
        setAnchorPath(anchor);
      }}
    />
  );
}

function click(name: string, init: MouseEventInit = {}) {
  fireEvent.click(screen.getByRole('button', { name }), init);
}

function selectedNames(): string[] {
  return screen
    .getAllByRole('button')
    .filter((button) => button.hasAttribute('data-selected'))
    .map((button) => button.textContent ?? '');
}

describe('FileTree range selection', () => {
  it('keeps the anchor fixed across consecutive shift-clicks', () => {
    render(<SelectionHost />);

    click('a.ts');
    click('e.ts', { shiftKey: true });
    expect(selectedNames()).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']);

    click('c.ts', { shiftKey: true });
    expect(selectedNames()).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('moves the anchor to the shift-clicked row when the anchor is hidden', () => {
    const rootNodes = [node('src', 'directory'), ...FLAT_FILES];
    const childrenById: ChildrenById = new Map([['src', [node('src/x.ts')]]]);
    const { rerender } = render(
      <SelectionHost
        rootNodes={rootNodes}
        childrenById={childrenById}
        expandedPaths={new Set(['/repo/src'])}
      />
    );
    click('x.ts');
    rerender(
      <SelectionHost rootNodes={rootNodes} childrenById={childrenById} expandedPaths={new Set()} />
    );

    click('b.ts', { shiftKey: true });
    expect(selectedNames()).toEqual(['b.ts']);

    click('d.ts', { shiftKey: true });
    expect(selectedNames()).toEqual(['b.ts', 'c.ts', 'd.ts']);
  });
});
