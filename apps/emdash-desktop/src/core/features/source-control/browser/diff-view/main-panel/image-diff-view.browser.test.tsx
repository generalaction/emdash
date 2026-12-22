import type { GitFileSource } from '@emdash/core/runtimes/git/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { gitFilePath } from '@core/features/source-control/api/browser/client';
import { commitRef } from '@core/primitives/git/api';
import { DiffTabResource } from '../stores/diff-tab-resource';
import { ImageDiffView } from './image-diff-view';

const { download, png } = vi.hoisted(() => ({
  download: vi.fn(),
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
}));

vi.mock('@core/features/source-control/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/features/source-control/api/browser/client')>()),
  getSourceControlClient: async () => ({ checkout: { download } }),
}));

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ path: '/repo', get: () => ({ statusRevision: 1 }) }),
}));

vi.mock('@core/features/files/api/browser/file-content', () => ({
  readImageFile: async () => ({ success: true, data: { dataUrl: 'data:image/png;base64,' + png } }),
}));

it.each([
  { group: 'disk', error: null, message: null },
  { group: 'disk', error: 'missing', message: 'File added' },
  { group: 'disk', error: 'too-large', message: 'Preview unavailable — file is too large' },
  { group: 'disk', error: 'git_error', message: 'Preview unavailable' },
  { group: 'staged', error: null, message: null },
] as const)('renders a $group image with Git error $error', async ({ group, error, message }) => {
  const tab = new DiffTabResource('tab', {
    path: gitFilePath('picture.png'),
    diffGroup: group,
    originalRef: commitRef('HEAD'),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const sources: GitFileSource[] = [];
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  download.mockImplementation(async (input: { source: GitFileSource }) => {
    // Like MessagePort.postMessage, reject any MobX proxies in the request.
    sources.push(structuredClone(input).source);
    if (error) return { success: false, error: { type: error } };
    return {
      success: true,
      data: { meta: { mimeType: 'image/png', size: bytes.length }, bytes: async () => bytes },
    };
  });

  try {
    root.render(
      <QueryClientProvider client={client}>
        <ImageDiffView
          projectId="project"
          workspaceId="workspace"
          activeFile={tab.toActiveFile()}
        />
      </QueryClientProvider>
    );
    await expect.element(page.getByAltText('modified')).toBeVisible();
    const original = client
      .getQueryCache()
      .find({ queryKey: ['image-diff', 'original'], exact: false });
    await expect.poll(() => original?.state.fetchStatus).toBe('idle');
    expect(original?.state.error).toBeNull();
    if (message) await expect.element(page.getByText(message)).toBeVisible();
    else await expect.element(page.getByAltText('original')).toBeVisible();
    expect(sources).toEqual(
      group === 'disk'
        ? [{ kind: 'revision', revision: commitRef('HEAD') }]
        : [{ kind: 'head' }, { kind: 'index' }]
    );
  } finally {
    root.unmount();
    host.remove();
    client.clear();
    download.mockReset();
  }
});
