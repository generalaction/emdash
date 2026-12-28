import { decodeResourceUri, formatAbsolute } from '@emdash/core/primitives/path/api';
import type { HostFileRef } from '@emdash/core/primitives/path/api';
import type { ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { MarkdownEditorRenderer } from '@core/features/editor/browser/renderers/markdown-renderer';
import { DiffContentPreview } from '@core/features/source-control/browser/diff-view/main-panel/diff-file-renderer';
import { ExternalLinkProvider } from '@core/primitives/external-links/browser';

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

const { open, readImageFile } = vi.hoisted(() => ({ open: vi.fn(), readImageFile: vi.fn() }));

vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => ({
    fs: {
      realPath: async ({ uri }: { uri: string }) => {
        const decoded = decodeResourceUri(uri);
        return decoded.success
          ? { success: true, data: { path: decoded.data.path } }
          : { success: false };
      },
    },
  }),
}));
vi.mock('@core/features/files/api/browser/file-content', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/features/files/api/browser/file-content')>()),
  readImageFile,
}));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ path: '/repo', sshConnectionId: undefined }),
  useWorkspaceId: () => 'workspace',
  useTaskComposition: () => ({}),
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ pane: { open } }),
}));
vi.mock('@core/features/editor/contributions/browser/monaco/sticky-diff-editor', () => ({
  StickyDiffEditor: () => null,
}));

function filePreview(content: string): ReactNode {
  const tab = { path: '/repo/docs/readme.md', bufferVersion: 1, bufferText: () => content };
  return <MarkdownEditorRenderer tab={tab as unknown as FileTabResource} />;
}

function diffPreview(content: string): ReactNode {
  const handle = { getText: () => content, onDidChange: () => () => {} };
  const side = {
    kind: 'facet',
    facet: { kind: 'disk' },
    entry: { status: { kind: 'ready' }, handleFor: () => handle },
  };
  return (
    <DiffContentPreview
      tab={{ path: 'docs/readme.md', status: 'modified' } as never}
      side={side as never}
      previewKind="markdown"
    />
  );
}

describe.each([
  ['file preview', filePreview],
  ['diff preview', diffPreview],
])('Markdown %s', (_name, preview) => {
  const openExternalLink = vi.fn();
  // A link the preview does not claim must not open a real browser page.
  const stopNavigation = (event: Event) => event.preventDefault();
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    // The only image on disk.
    readImageFile.mockImplementation(async (ref: HostFileRef) =>
      formatAbsolute(ref.path) === '/repo/docs/my notes/diagram 1.png'
        ? { success: true, data: { dataUrl: PNG, mimeType: 'image/png', truncated: false } }
        : { success: false }
    );
    window.addEventListener('click', stopNavigation);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    root.unmount();
    host.remove();
    window.removeEventListener('click', stopNavigation);
  });

  const render = (content: string) =>
    root.render(
      <ExternalLinkProvider openExternalLink={openExternalLink}>
        {preview(content)}
      </ExternalLinkProvider>
    );

  it.each([
    '![diagram](my%20notes/diagram%201.png)',
    '![diagram](<my notes/diagram 1.png>)',
    '<img alt="diagram" src="my%20notes/diagram%201.png">',
  ])('loads the image in %s', async (content) => {
    render(content);
    await expect.element(page.getByAltText('diagram')).toHaveAttribute('src', PNG);
    const image = page.getByAltText('diagram').element() as HTMLImageElement;
    await expect.poll(() => image.naturalWidth).toBe(1);
  });

  it('does not read an image outside the workspace', async () => {
    render('![outside](%2e%2e/%2e%2e/outside-secret.png)');
    await expect.element(page.getByText('[Image not found:')).toBeVisible();
    expect(readImageFile).not.toHaveBeenCalled();
  });

  it.each([
    ['%20note.md', '/repo/docs/ note.md'],
    ['note.md', '/repo/docs/note.md'],
    ['my%20notes/what%3F.md', '/repo/docs/my notes/what?.md'],
    ['issue%231.md#top', '/repo/docs/issue#1.md'],
    ['100%_done.md', '/repo/docs/100%_done.md'],
    ['café.md', '/repo/docs/café.md'],
  ])('opens the link %s in a file tab', async (href, path) => {
    render(`[target](${href})`);
    await page.getByRole('link', { name: 'target' }).click();
    expect(open.mock.calls).toEqual([['file', { path }, { preview: false }]]);
    expect(openExternalLink).not.toHaveBeenCalled();
  });

  it('opens an external link outside the workspace tabs', async () => {
    render('[target](https://example.com/my%20page)');
    await page.getByRole('link', { name: 'target' }).click();
    expect(openExternalLink).toHaveBeenCalledExactlyOnceWith('https://example.com/my%20page');
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['%2e%2e/%2e%2e/outside.md', '%2f%2fevil.com/a.md'])(
    'does not open the outside link %s',
    async (href) => {
      render(`[target](${href})`);
      await page.getByRole('link', { name: 'target' }).click();
      expect(open).not.toHaveBeenCalled();
      expect(openExternalLink).not.toHaveBeenCalled();
    }
  );
});
