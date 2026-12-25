import { Toaster } from '@emdash/ui/react/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import type { ProviderAccountSummary } from '@core/primitives/provider-accounts/api';
import { IntegrationAccountRows } from './IntegrationAccountsSection';
import type { IntegrationItem } from './IntegrationsCard';

const mocks = vi.hoisted(() => ({
  setDefault: vi.fn(),
  disconnect: vi.fn(),
  openModal: vi.fn(),
  countProjects: vi.fn(),
}));

vi.mock('@core/features/integrations/contributions/browser/integration-icon', () => ({
  IntegrationIcon: () => null,
}));
vi.mock('@core/features/integrations/contributions/browser/integrations-provider', () => ({
  useIntegrationsContext: () => ({
    setDefaultIntegrationAccount: mocks.setDefault,
    disconnectIntegration: mocks.disconnect,
    isIntegrationMutating: () => false,
  }),
}));
vi.mock('@core/features/projects/api/browser/client', () => ({
  getProjectsWireClient: async () => ({ countProjectsUsingProviderAccount: mocks.countProjects }),
}));
vi.mock('@core/manifests/browser/modal-api', () => ({ useOpenModal: () => mocks.openModal }));

const integration = {
  id: 'linear',
  name: 'Linear',
  canReconnect: true,
} as unknown as IntegrationItem;
const accounts = [
  { accountId: '1', displayName: 'Work', isDefault: true },
  { accountId: '2', displayName: 'Home', isDefault: false },
] as unknown as ProviderAccountSummary[];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.setDefault.mockResolvedValue({ success: true });
  mocks.disconnect.mockResolvedValue({ success: true });
  mocks.openModal.mockResolvedValue({ success: true });
  mocks.countProjects.mockResolvedValue(0);
});

afterEach(async () => {
  await cleanup();
});

async function renderRows() {
  return await render(
    <>
      <IntegrationAccountRows integration={integration} accounts={accounts} />
      <Toaster />
    </>
  );
}

describe('IntegrationAccountRows', () => {
  it('set default rejection shows an error', async () => {
    mocks.setDefault.mockRejectedValue(new Error('connection closed'));
    await renderRows();

    await page.getByLabelText('Set Home as default Linear account').last().click();

    await expect.element(page.getByText('Unable to update default account')).toBeInTheDocument();
    await expect.element(page.getByText('connection closed')).toBeInTheDocument();
    expect(page.getByText('Default Linear account updated').query()).toBeNull();
  });

  it('remove rejection shows an error', async () => {
    mocks.disconnect.mockRejectedValue(new Error('connection closed'));
    await renderRows();

    await page.getByLabelText('Remove Home').last().click();

    await expect.element(page.getByText('Unable to remove account')).toBeInTheDocument();
    await expect.element(page.getByText('connection closed')).toBeInTheDocument();
    expect(page.getByText('Linear account removed').query()).toBeNull();
  });

  it('notes when project usage cannot be checked', async () => {
    mocks.countProjects.mockRejectedValue(new Error('connection closed'));
    mocks.openModal.mockResolvedValue({ success: false });
    await renderRows();

    await page.getByLabelText('Remove Home').last().click();

    await expect.poll(() => mocks.openModal.mock.calls.length).toBe(1);
    expect(mocks.openModal.mock.calls[0]?.[0].description).toContain(
      'could not check which projects use this account'
    );
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });

  it('does not nest account action buttons', async () => {
    const { container } = await renderRows();

    expect(container.querySelectorAll('[aria-label="Remove Home"]')).toHaveLength(1);
    expect(container.querySelector('button button')).toBeNull();
  });
});
