import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import type { ProviderCustomConfig } from '@core/primitives/app-settings/api';
import { InstalledAgentContent } from './InstalledAgentContent';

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

  it('does not nest the help buttons', async () => {
    const { container } = await renderForm({});
    expect(container.querySelectorAll('[aria-label="More information"]')).toHaveLength(2);
    expect(container.querySelector('button button')).toBeNull();
  });
});
