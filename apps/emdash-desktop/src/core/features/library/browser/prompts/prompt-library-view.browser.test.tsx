import { toast } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { PromptLibraryView } from './prompt-library-view';

const client = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
const openModal = vi.hoisted(() => vi.fn());
vi.mock('@core/features/library/api/browser/client', () => ({
  getPromptLibraryClient: async () => client,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => openModal }));
vi.mock('@core/primitives/keybindings/browser', () => ({
  useSearchFocusHotkeys: () => ({ current: null }),
}));

const saved = { id: 'custom', title: 'Custom prompt', prompt: 'Do the custom thing' };

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement;
let root: Root;
let queries: QueryClient;
beforeEach(() => {
  client.get.mockReset();
  client.update.mockReset();
  openModal.mockReset();
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  queries.clear();
  vi.restoreAllMocks();
});
const render = () =>
  act(async () =>
    root.render(
      <QueryClientProvider client={queries}>
        <PromptLibraryView />
      </QueryClientProvider>
    )
  );

it('blocks adding prompts while the saved ones could not be loaded', async () => {
  client.get.mockRejectedValueOnce(new Error('database is locked')).mockResolvedValue([saved]);
  await render();

  await expect.element(page.getByText('Could not load prompts.')).toBeVisible();
  await expect.element(page.getByText('database is locked')).toBeVisible();
  const add = page.getByRole('button', { name: 'New Prompt' });
  await expect.element(add).toBeDisabled();

  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByText('Custom prompt')).toBeVisible();
  await expect.element(add).toBeEnabled();
});

it('reports a failed save and keeps the saved prompts', async () => {
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error');
  // The reload after the failure never answers, so only the rollback can restore the list.
  client.get.mockResolvedValueOnce([saved]).mockReturnValue(new Promise(() => {}));
  client.update.mockRejectedValue(new Error('disk full'));
  openModal.mockResolvedValue({
    success: true,
    data: { title: 'Unsaved one', prompt: 'Not stored' },
  });
  await render();

  await page.getByRole('button', { name: 'New Prompt' }).click();

  await vi.waitFor(() => expect(notify).toHaveBeenCalledExactlyOnceWith('Could not save prompts'));
  expect(client.update).toHaveBeenCalledWith({
    prompts: [saved, { id: expect.any(String), title: 'Unsaved one', prompt: 'Not stored' }],
  });
  await expect.element(page.getByText('Custom prompt')).toBeVisible();
  await expect.element(page.getByText('Unsaved one')).not.toBeInTheDocument();
});
