// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownEditorRenderer } from '@core/features/editor/browser/renderers/markdown-renderer';
import { DiffContentPreview } from '@core/features/source-control/browser/diff-view/main-panel/diff-file-renderer';

const IMAGE_DATA_URL = 'data:image/png;base64,AAAA';

// The workspace is /repo. Images are readable at their on-disk paths only, and opened tabs are
// recorded.
const workspace = vi.hoisted(() => ({
  images: new Set(['/repo/docs/my shot.png', '/repo/docs/图片.png']),
  openTab: vi.fn(),
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ path: '/repo', sshConnectionId: undefined }),
  useWorkspaceId: () => 'workspace',
  useTaskComposition: () => ({}),
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ pane: { open: workspace.openTab } }),
}));
vi.mock('@core/features/editor/api/browser/renderers/workspace-resource-read', () => ({
  createWorkspaceResourceReader: () => ({
    readImage: async (path: string) => (workspace.images.has(path) ? IMAGE_DATA_URL : null),
  }),
}));
vi.mock('@core/features/editor/contributions/browser/monaco/sticky-diff-editor', () => ({
  StickyDiffEditor: () => null,
}));

const README = [
  '![spaced](<docs/my shot.png>)',
  '![escaped](docs/my%20shot.png)',
  '![unicode](docs/图片.png)',
  '[Guide](<docs/用户 指南.md>)',
].join('\n\n');

function fileTabPreview() {
  return createElement(MarkdownEditorRenderer, {
    tab: { path: '/repo/README.md', bufferVersion: 0, bufferText: () => README } as never,
  });
}

function diffViewPreview() {
  const handle = { getText: () => README, onDidChange: () => () => {} };
  const side = {
    kind: 'facet',
    facet: { kind: 'disk' },
    entry: { status: { kind: 'ready' }, handleFor: () => handle },
  };
  return createElement(DiffContentPreview, {
    tab: { path: 'README.md', status: 'modified' } as never,
    side: side as never,
    previewKind: 'markdown',
  });
}

describe.each([
  ['file tab', fileTabPreview],
  ['diff view', diffViewPreview],
])('Markdown preview in a %s', (_name, preview) => {
  afterEach(() => {
    cleanup();
    workspace.openTab.mockClear();
  });

  it('shows images whose path has a space or a non-ASCII character', async () => {
    render(preview());
    for (const alt of ['spaced', 'escaped', 'unicode']) {
      expect((await screen.findByAltText(alt)).getAttribute('src')).toBe(IMAGE_DATA_URL);
    }
  });

  it('opens a linked file whose path has a space and non-ASCII characters', () => {
    render(preview());
    fireEvent.click(screen.getByText('Guide'));
    expect(workspace.openTab).toHaveBeenCalledWith(
      'file',
      { path: '/repo/docs/用户 指南.md' },
      { preview: false }
    );
  });
});
