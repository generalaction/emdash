import '@emdash/ui/style.css';
import { err, ok } from '@emdash/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { getAgentsClient } from '@core/features/agents/api/browser/client';
import { AgentDetailSheet } from './AgentDetailSheet';

const mocks = vi.hoisted(() => ({ getSettings: vi.fn(), updateSettings: vi.fn() }));

vi.mock('@core/features/agents/api/browser/client', { spy: true });
vi.mock('@core/features/agents/api/browser/use-agents', () => ({
  useAgents: () => ({ data: [{ id: 'codex', status: 'available', installOptions: [] }] }),
}));
vi.mock('./AgentIntegrationSection', () => ({
  AgentHooksSection: () => null,
  AgentTrustSection: () => null,
}));
vi.mock('./AgentMcpSection', () => ({
  AgentMcpSection: () => null,
  useManageMcpSettingsNavigation: () => vi.fn(),
}));
vi.mock('./AgentSheetHeaderSection', () => ({ AgentSheetHeaderSection: () => null }));
vi.mock('@core/features/settings/contributions/browser/agents-page/InstallSection', () => ({
  InstallSection: () => null,
}));

const stored = { extraArgs: '--stored' };
const loaded = ok({ value: stored, defaults: {}, overrides: stored });
const form = page.getByText('Advanced settings', { exact: true });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAgentsClient).mockResolvedValue(mocks as never);
});

afterEach(async () => {
  await cleanup();
});

async function renderSheet() {
  await render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <AgentDetailSheet agentId="codex" onClose={vi.fn()} />
    </QueryClientProvider>
  );
  await expect.element(page.getByText('Agent Settings', { exact: true })).toBeVisible();
}

async function expectStoredSettings() {
  await form.click();
  await expect.element(page.getByLabelText('Additional parameters')).toHaveValue('--stored');
}

it('shows no settings form until the settings have been read', async () => {
  let finishLoading!: (result: typeof loaded) => void;
  mocks.getSettings.mockReturnValue(new Promise((resolve) => (finishLoading = resolve)));
  await renderSheet();
  await expect.poll(() => mocks.getSettings.mock.calls.length).toBe(1);

  expect(form.query()).toBeNull();

  finishLoading(loaded);
  await expectStoredSettings();
});

it('offers a retry instead of the form when the settings cannot be read', async () => {
  mocks.getSettings.mockResolvedValue(err({ type: 'host-unavailable', message: 'offline' }));
  await renderSheet();

  const retry = page.getByRole('button', { name: 'Try again' });
  await expect.element(retry).toBeVisible();
  expect(form.query()).toBeNull();

  mocks.getSettings.mockResolvedValue(loaded);
  await retry.click();
  await expectStoredSettings();
  expect(mocks.updateSettings).not.toHaveBeenCalled();
});
