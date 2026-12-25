import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { toast } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeAll, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as AgentsClientModule from '@core/features/agents/api/browser/client';
import { useMcps } from './useMcps';

vi.mock('@core/features/agents/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentsClientModule>()),
  getAgentsClient: async () => ({
    probeAll: async () => ({
      success: false,
      error: { type: 'host-unavailable', message: 'ssh down' },
    }),
  }),
}));
vi.mock('../live-model-hooks', () => ({
  useInstalledMcpServersLiveModel: () => ({ data: [], isLoading: false }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

it('refresh failure shows a toast', async () => {
  const notify = vi.spyOn(toast, 'error').mockReturnValue('error');
  const queries = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  function Refresh() {
    const { refresh } = useMcps(LOCAL_HOST_REF);
    return <button onClick={refresh}>Refresh</button>;
  }
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queries}>
          <Refresh />
        </QueryClientProvider>
      )
    );
    await page.getByRole('button', { name: 'Refresh' }).click();

    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledExactlyOnceWith('Failed to refresh MCP data')
    );
  } finally {
    notify.mockRestore();
    act(() => root.unmount());
    host.remove();
    queries.clear();
  }
});
