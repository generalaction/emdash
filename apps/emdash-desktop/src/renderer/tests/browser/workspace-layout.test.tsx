// 5395361f8a, workspace-sidebar half: dragging the workspace left sidebar
// narrower had no floor, so it could settle at any sliver width. The panel keeps
// a 200px floor and snaps to collapsed (0) below it, so its width is always 0 or
// at least the floor. Its task-sidebar half (the 280px floor in main-panel.tsx)
// is not tested here.
import '@emdash/ui/style.css';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkspaceLayout } from '@renderer/lib/layout/workspace-layout';

vi.mock('@core/features/workbench/contributions/browser/layout-provider', () => ({
  useWorkspaceLayoutContext: () => ({
    isLeftOpen: true,
    isZenActive: false,
    toggleLeftSidebar: vi.fn(),
    toggleZenMode: vi.fn(),
    layoutStorage: { getItem: () => null, setItem: () => {} },
  }),
}));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  host.style.height = '400px';
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it.each([1000, 1600, 2400])(
  'keeps the left sidebar at 0 or at least 200px while shrinking it (%ipx window)',
  async (width) => {
    host.style.width = `${width}px`;
    await act(async () => {
      root.render(
        <WorkspaceLayout
          leftSidebar={<div data-testid="left-sidebar" className="h-full w-full" />}
          mainContent={<div className="h-full w-full" />}
        />
      );
    });
    const separator = host.querySelector<HTMLElement>('[role="separator"]');
    const sidebar = host.querySelector<HTMLElement>('[data-testid="left-sidebar"]');
    expect(separator).not.toBeNull();
    expect(sidebar).not.toBeNull();

    const widths: number[] = [];
    for (let step = 0; step < 6; step++) {
      await act(async () => {
        separator!.focus();
        separator!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      });
      widths.push(Math.round(sidebar!.getBoundingClientRect().width));
    }

    expect(widths.at(-1)).toBe(0);
    expect(widths.filter((w) => w > 0 && w < 199)).toEqual([]);
  }
);
