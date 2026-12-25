import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { ok } from '@emdash/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { useAgentSettings } from '@core/features/agents/api/browser/use-agent-settings';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';
import { InstalledAgentContent } from './InstalledAgentContent';

const mocks = vi.hoisted(() => ({ getAgentsClient: vi.fn() }));

vi.mock('@core/features/agents/api/browser/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAgentsClient: mocks.getAgentsClient,
}));

afterEach(async () => {
  await cleanup();
});

const name = (row: number) => page.getByLabelText(`Environment variable ${row} name`);
const value = (row: number) => page.getByLabelText(`Environment variable ${row} value`);

async function renderForm(initial: ProviderCustomConfig) {
  const update = vi.fn();
  const reset = vi.fn();
  const form = (storedConfig: ProviderCustomConfig, isOverridden: boolean) => (
    <InstalledAgentContent
      storedConfig={storedConfig}
      isOverridden={isOverridden}
      isLoading={false}
      update={update}
      reset={reset}
    />
  );
  const screen = await render(form(initial, false));
  await page.getByText('Advanced settings').click();
  return {
    update,
    reset,
    container: screen.container,
    store: async (config: ProviderCustomConfig) => {
      await screen.rerender(form(config, true));
    },
  };
}

/** The form on the real settings hook. The first write is held until `releaseFirstWrite`. */
async function renderConnectedForm(initial: ProviderCustomConfig) {
  let stored = initial;
  const writes: ProviderCustomConfig[] = [];
  let releaseFirstWrite!: () => void;
  let held: Promise<void> | undefined = new Promise((resolve) => (releaseFirstWrite = resolve));
  const updateSettings = vi.fn(async ({ config }: { config: ProviderCustomConfig }) => {
    const wait = held;
    held = undefined;
    await wait;
    stored = config;
    writes.push(config);
    return ok();
  });
  mocks.getAgentsClient.mockResolvedValue({
    getSettings: async () => ok({ value: stored, defaults: {}, overrides: stored }),
    getDefaultSettings: async () => ok({}),
    updateSettings,
  });
  function ConnectedForm() {
    const settings = useAgentSettings('codex', LOCAL_HOST_REF);
    return (
      <InstalledAgentContent
        storedConfig={settings.value}
        isOverridden={settings.isOverridden}
        isLoading={settings.isLoading}
        update={settings.update}
        reset={settings.reset}
      />
    );
  }
  const queryClient = new QueryClient();
  await render(
    <QueryClientProvider client={queryClient}>
      <ConnectedForm />
    </QueryClientProvider>
  );
  await expect.poll(() => queryClient.isFetching()).toBe(0);
  await page.getByText('Advanced settings').click();
  return {
    updateSettings,
    writes,
    releaseFirstWrite,
    settled: () => expect.poll(() => queryClient.isMutating() + queryClient.isFetching()).toBe(0),
  };
}

describe('InstalledAgentContent', () => {
  it('saving one field keeps edits in another', async () => {
    const { update, store } = await renderForm({});
    await page.getByRole('button', { name: 'Add variable' }).click();
    await name(1).fill('API_KEY');
    await value(1).click();
    expect(update).toHaveBeenCalledTimes(1);
    const saved = update.mock.calls[0]![0] as ProviderCustomConfig;
    expect(saved.env).toEqual({ API_KEY: '' });

    await value(1).fill('secret');
    await store(saved);

    await expect.element(value(1)).toHaveValue('secret');
  });

  it('keeps a newly added blank row when an earlier save arrives', async () => {
    const { update, store } = await renderForm({});
    await page.getByRole('button', { name: 'Add variable' }).click();
    await name(1).fill('API_KEY');
    await page.getByRole('button', { name: 'Add variable' }).click();
    await expect.element(name(2)).toBeVisible();

    await store(update.mock.calls[0]![0] as ProviderCustomConfig);

    await expect.element(name(2)).toBeVisible();
  });

  it('shows a config that was changed elsewhere', async () => {
    const { update, store } = await renderForm({ env: { API_KEY: 'old' } });
    await value(1).fill('mine');
    await name(1).click();
    expect(update).toHaveBeenCalledTimes(1);
    await store(update.mock.calls[0]![0] as ProviderCustomConfig);

    await store({ env: { API_KEY: 'theirs' } });
    await expect.element(value(1)).toHaveValue('theirs');

    // The same values as this form's own save, but now set elsewhere.
    await store({ env: { API_KEY: 'mine' } });
    await expect.element(value(1)).toHaveValue('mine');
  });

  it('keeps the newest values when an earlier save is slow', async () => {
    const { updateSettings, writes, releaseFirstWrite, settled } = await renderConnectedForm({});
    await page.getByRole('button', { name: 'Add variable' }).click();
    await name(1).fill('API_KEY');
    await value(1).click();
    await expect.poll(() => updateSettings.mock.calls.length).toBe(1);
    await value(1).fill('secret');
    await name(1).click();
    await value(1).fill('secret and more');
    // Time for the later saves to overtake the first one, if they can.
    await new Promise((resolve) => setTimeout(resolve, 200));

    releaseFirstWrite();
    await expect.poll(() => writes.length).toBe(3);
    await settled();

    expect.soft(writes.map((config) => config.env?.API_KEY)).toEqual(['', 'secret', 'secret']);
    await expect.element(value(1)).toHaveValue('secret and more');
  });

  it('keeps text typed while a reset to defaults is pending', async () => {
    const { updateSettings, releaseFirstWrite, settled } = await renderConnectedForm({
      extraArgs: '--old',
    });
    const extraArgs = page.getByLabelText('Additional parameters');
    await page.getByText('Reset to defaults').click();
    await expect.element(extraArgs).toHaveValue('');
    await expect.poll(() => updateSettings.mock.calls.length).toBe(1);
    await extraArgs.fill('--new');

    releaseFirstWrite();
    await settled();

    await expect.element(extraArgs).toHaveValue('--new');
  });

  it('resets from a button of its own', async () => {
    const { reset, store, container } = await renderForm({});
    await store({ extraArgs: '--old' });

    expect(container.querySelector('button button')).toBeNull();
    await page.getByRole('button', { name: 'Reset to defaults' }).click();
    expect(reset).toHaveBeenCalledTimes(1);
    await expect.element(page.getByLabelText('Additional parameters')).toBeVisible();
  });

  it('does not nest the help buttons', async () => {
    const { container } = await renderForm({});
    expect(container.querySelectorAll('[aria-label="More information"]')).toHaveLength(2);
    expect(container.querySelector('button button')).toBeNull();
  });
});
