import { toast } from '@emdash/ui/react/primitives';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type * as AgentsClientModule from '@core/features/agents/api/browser/client';
import { AgentsPanel } from '@core/features/settings/contributions/browser/agents-page/AgentsPanel';
import { InstallSection } from '@core/features/settings/contributions/browser/agents-page/InstallSection';

const client = vi.hoisted(() => ({ probeAll: vi.fn() }));
vi.mock('@core/features/agents/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentsClientModule>()),
  getAgentsClient: async () => client,
}));
vi.mock('@core/features/settings/browser/agents-page/CliAgentsList', () => ({
  CliAgentsList: ({ toolbar }: { toolbar: ReactNode }) => toolbar,
}));

const unreachable = {
  success: false,
  error: { type: 'host-unavailable', message: 'ssh down' },
} as const;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('refreshing agent installations', () => {
  let host: HTMLDivElement;
  let root: Root;
  let queries: QueryClient;
  beforeEach(() => {
    client.probeAll.mockReset();
    queries = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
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
  const render = (node: ReactNode) =>
    act(async () =>
      root.render(<QueryClientProvider client={queries}>{node}</QueryClientProvider>)
    );

  /** Clicks Refresh in the installation menu and returns the promise its toast follows. */
  async function refreshFromMenu(): Promise<{ outcome: Promise<string> }> {
    const promises: Promise<string>[] = [];
    vi.spyOn(toast, 'promise').mockImplementation(((promise: Promise<unknown>) => {
      promises.push(
        promise.then(
          () => 'success',
          () => 'error'
        )
      );
      return 'toast';
    }) as never);
    await render(<InstallSection agentId="claude" agentPayload={undefined} installOptions={[]} />);
    await page.getByRole('button', { name: 'Installation options' }).click();
    await page.getByRole('menuitem', { name: 'Refresh' }).click();
    await vi.waitFor(() => expect(promises).toHaveLength(1));
    return { outcome: promises[0]! };
  }

  it('failed refresh rejects', async () => {
    client.probeAll.mockResolvedValue(unreachable);
    const { outcome } = await refreshFromMenu();

    expect(await outcome).toBe('error');
  });

  it('settles when the sheet closes before the refresh ends', async () => {
    let finish = (_result: unknown) => {};
    client.probeAll.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const { outcome } = await refreshFromMenu();

    await render(null);
    finish({ success: true, data: undefined });

    expect(await outcome).toBe('success');
  });

  it('the agents list reports a failed refresh and can refresh again', async () => {
    const notify = vi.spyOn(toast, 'error').mockReturnValue('error');
    client.probeAll.mockResolvedValue(unreachable);
    await render(<AgentsPanel />);
    const refresh = page.getByRole('button', { name: /refresh/i });
    await refresh.click();

    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledExactlyOnceWith('Failed to refresh installations')
    );
    await expect.element(refresh).toBeEnabled();
  });
});
