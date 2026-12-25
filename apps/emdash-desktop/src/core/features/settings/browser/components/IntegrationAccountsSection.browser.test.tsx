import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import type { ProviderAccountSummary } from '@core/primitives/provider-accounts/api';
import { IntegrationAccountRows } from './IntegrationAccountsSection';
import type { IntegrationItem } from './IntegrationsCard';

const mocks = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  setDefault: vi.fn(),
  disconnect: vi.fn(),
  openModal: vi.fn(),
  countProjects: vi.fn(),
}));

vi.mock('@emdash/ui/react/primitives', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useToast: () => ({ toast: mocks.toast }),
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

describe('IntegrationAccountRows', () => {
  it('set default rejection shows an error', async () => {
    mocks.setDefault.mockRejectedValue(new Error('connection closed'));
    await render(<IntegrationAccountRows integration={integration} accounts={accounts} />);

    await page.getByLabelText('Set Home as default Linear account').last().click();

    await expect
      .poll(() => mocks.toast.error.mock.calls)
      .toEqual([['Unable to update default account', { description: 'connection closed' }]]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('remove rejection shows an error', async () => {
    mocks.disconnect.mockRejectedValue(new Error('connection closed'));
    await render(<IntegrationAccountRows integration={integration} accounts={accounts} />);

    await page.getByLabelText('Remove Home').last().click();

    await expect
      .poll(() => mocks.toast.error.mock.calls)
      .toEqual([['Unable to remove account', { description: 'connection closed' }]]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('notes when project usage cannot be checked', async () => {
    mocks.countProjects.mockRejectedValue(new Error('connection closed'));
    mocks.openModal.mockResolvedValue({ success: false });
    await render(<IntegrationAccountRows integration={integration} accounts={accounts} />);

    await page.getByLabelText('Remove Home').last().click();

    await expect.poll(() => mocks.openModal.mock.calls.length).toBe(1);
    expect(mocks.openModal.mock.calls[0]?.[0].description).toContain(
      'could not check which projects use this account'
    );
    expect(mocks.disconnect).not.toHaveBeenCalled();
  });

  it('does not nest account action buttons', async () => {
    const { container } = await render(
      <IntegrationAccountRows integration={integration} accounts={accounts} />
    );

    expect(container.querySelectorAll('[aria-label="Remove Home"]')).toHaveLength(1);
    expect(container.querySelector('button button')).toBeNull();
  });
});
