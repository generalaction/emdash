import type { GitFileSource } from '@emdash/core/runtimes/git/api';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { gitFilePath } from '@core/features/source-control/api/browser/client';
import { commitRef } from '@core/primitives/git/api';
import { DiffTabResource } from '../stores/diff-tab-resource';
import { ImageDiffView } from './image-diff-view';

const { download, readImageFile, png } = vi.hoisted(() => ({
  download: vi.fn(),
  readImageFile: vi.fn(),
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
}));

vi.mock('@core/features/source-control/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/features/source-control/api/browser/client')>()),
  getSourceControlClient: async () => ({ checkout: { download } }),
}));

vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ path: '/repo', get: () => ({ statusRevision: 1 }) }),
}));

vi.mock('@core/features/files/api/browser/file-content', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/features/files/api/browser/file-content')>()),
  readImageFile,
}));

beforeEach(() => {
  readImageFile.mockResolvedValue({
    success: true,
    data: { dataUrl: 'data:image/png;base64,' + png },
  });
});

it('shows failure when the image read rejects', async () => {
  readImageFile.mockRejectedValue(new Error('host disconnected'));
  download.mockRejectedValue(new Error('host disconnected'));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    root.render(
      <QueryClientProvider client={client}>
        <ImageDiffView
          projectId="project"
          workspaceId="workspace"
          activeFile={{
            path: gitFilePath('picture.png'),
            type: 'disk',
            group: 'disk',
            originalRef: commitRef('HEAD'),
          }}
        />
      </QueryClientProvider>
    );
    await expect.poll(() => host.textContent?.match(/Failed to load image/g)?.length).toBe(2);
    expect(host.textContent).not.toContain('Loading');
  } finally {
    root.unmount();
    host.remove();
    client.clear();
    download.mockReset();
  }
});

it.each([
  { group: 'disk', error: null, message: null },
  { group: 'disk', error: 'missing', message: 'File added' },
  { group: 'disk', error: 'too-large', message: 'Preview unavailable — file is too large' },
  { group: 'disk', error: 'git_error', message: 'Preview unavailable' },
  { group: 'staged', error: null, message: null },
  { group: 'git', error: null, message: null },
] as const)('renders a $group image with Git error $error', async ({ group, error, message }) => {
  const tab = new DiffTabResource({
    path: gitFilePath('picture.png'),
    diffGroup: group,
    originalRef: commitRef('HEAD'),
    modifiedRef: group === 'git' ? commitRef('abc1234') : undefined,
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
    // The same sides as a text diff: unstaged changes compare with the index.
    expect(sources).toEqual(
      {
        disk: [{ kind: 'index' }],
        staged: [{ kind: 'head' }, { kind: 'index' }],
        git: [
          { kind: 'revision', revision: commitRef('HEAD') },
          { kind: 'revision', revision: commitRef('abc1234') },
        ],
      }[group]
    );
  } finally {
    root.unmount();
    host.remove();
    client.clear();
    download.mockReset();
  }
});
