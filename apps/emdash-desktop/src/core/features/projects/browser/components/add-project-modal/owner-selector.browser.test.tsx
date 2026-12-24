import '@emdash/ui/style.css';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ProviderAccountSummary } from '@core/primitives/provider-accounts/api/provider-account-summary';
import { OwnerSelector, type OwnerOption } from './owner-selector';

it('changes accounts inside the owner menu without selecting an owner', async () => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onAccountChange = vi.fn();
  const onOwnerChange = vi.fn();
  const accounts: ProviderAccountSummary[] = [
    { providerId: 'github', accountId: 'personal', displayName: 'Personal', isDefault: true },
    { providerId: 'github', accountId: 'work', displayName: 'Work', isDefault: false },
  ];
  try {
    await act(async () =>
      root.render(
        <OwnerSelector
          owners={[{ value: 'org', label: 'My organization', avatarUrl: '' }]}
          owner={null}
          accounts={accounts}
          selectedAccount={accounts[0]!}
          onAccountChange={onAccountChange}
          onOwnerChange={onOwnerChange}
          provider="github"
        />
      )
    );
    const ownerTrigger = host.querySelector<HTMLButtonElement>('[aria-label="Repository owner"]')!;
    await act(async () => ownerTrigger.click());
    await act(async () => page.getByRole('combobox', { name: 'GitHub account' }).click());
    await act(async () => page.getByRole('option', { name: 'Work' }).click());

    expect(onAccountChange).toHaveBeenCalledExactlyOnceWith('work');
    expect(onOwnerChange).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

describe('searching owners', () => {
  const owners: OwnerOption[] = [
    'octo-user',
    ...Array.from({ length: 250 }, (_, index) => `org-${String(index).padStart(3, '0')}`),
  ].map((login) => ({ value: login, label: login, avatarUrl: '' }));
  const accounts: ProviderAccountSummary[] = [
    { providerId: 'github', accountId: 'personal', displayName: 'Personal', isDefault: true },
    { providerId: 'github', accountId: 'work', displayName: 'Work', isDefault: false },
  ];
  const onOwnerChange = vi.fn();
  const onAccountChange = vi.fn();
  const trigger = page.getByRole('combobox', { name: 'Repository owner' });
  const search = page.getByPlaceholder('Search owners...');
  const options = page.getByRole('option');
  let host: HTMLDivElement;
  let root: Root;

  function Harness() {
    const [owner, setOwner] = useState<OwnerOption | null>(owners[0]!);
    const [accountId, setAccountId] = useState('personal');
    return (
      <OwnerSelector
        owners={owners}
        owner={owner}
        accounts={accounts}
        selectedAccount={accounts.find((account) => account.accountId === accountId)!}
        onOwnerChange={(nextOwner) => {
          onOwnerChange(nextOwner.value);
          setOwner(nextOwner);
        }}
        onAccountChange={(nextAccountId) => {
          onAccountChange(nextAccountId);
          setAccountId(nextAccountId);
        }}
        provider="github"
      />
    );
  }

  function optionLabels() {
    return options.elements().map((option) => option.textContent?.trim());
  }

  beforeEach(async () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = false;
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    root.render(<Harness />);
    await userEvent.click(trigger);
    await expect.element(search).toHaveFocus();
    await expect.poll(() => options.elements().length).toBe(owners.length);
  });

  afterEach(() => {
    root.unmount();
    host.remove();
  });

  it.each(['org-249', 'ORG-249', 'g-249'])('selects the match for %s with Enter', async (query) => {
    await userEvent.type(search, query);
    await expect.poll(optionLabels).toEqual(['org-249']);
    await userEvent.keyboard('{Enter}');

    await expect.element(trigger).toHaveTextContent('org-249');
    expect(onOwnerChange).toHaveBeenCalledExactlyOnceWith('org-249');
  });

  it('moves through the matches with the arrow keys', async () => {
    await userEvent.type(search, 'org-24');
    await expect
      .poll(optionLabels)
      .toEqual(Array.from({ length: 10 }, (_, index) => `org-24${index}`));
    await userEvent.keyboard('{ArrowDown}{Enter}');

    await expect.element(trigger).toHaveTextContent('org-241');
    expect(onOwnerChange).toHaveBeenCalledExactlyOnceWith('org-241');
  });

  it('shows the empty message when nothing matches', async () => {
    const empty = page.getByText('No owners found.');
    await expect.element(empty).not.toBeInTheDocument();

    await userEvent.type(search, 'zzz-missing');
    await expect.poll(optionLabels).toEqual([]);
    await expect.element(empty).toBeVisible();

    await userEvent.clear(search);
    await expect.poll(() => options.elements().length).toBe(owners.length);
    await expect.element(empty).not.toBeInTheDocument();
  });

  it('selects nothing when Enter is pressed without a match', async () => {
    await userEvent.type(search, 'zzz-missing');
    await expect.poll(optionLabels).toEqual([]);
    await userEvent.keyboard('{Enter}');

    await expect.element(trigger).toHaveTextContent('octo-user');
    expect(onOwnerChange).not.toHaveBeenCalled();
  });

  it('closes after clicking a match and reopens with every owner', async () => {
    await userEvent.type(search, 'org-249');
    await expect.poll(optionLabels).toEqual(['org-249']);
    await userEvent.click(options.first());

    expect(onOwnerChange).toHaveBeenCalledExactlyOnceWith('org-249');
    await expect.element(trigger).toHaveTextContent('org-249');
    await expect.element(search).not.toBeInTheDocument();

    await userEvent.click(trigger);
    await expect.element(search).toHaveValue('');
    await expect.poll(() => options.elements().length).toBe(owners.length);
  });

  it('drops the previous search when reopened before the close animation ends', async () => {
    await userEvent.type(search, 'org-249');
    await expect.poll(optionLabels).toEqual(['org-249']);
    const triggerElement = trigger.element() as HTMLButtonElement;
    options
      .first()
      .element()
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await expect.poll(() => triggerElement.getAttribute('aria-expanded')).toBe('false');
    expect(search.query()).not.toBeNull();
    triggerElement.click();

    await expect.element(search).toHaveValue('');
    await expect.poll(() => options.elements().length).toBe(owners.length);
    await userEvent.type(search, 'org-003');
    await expect.poll(optionLabels).toEqual(['org-003']);
  });

  it('searches owners after switching accounts', async () => {
    await userEvent.click(page.getByRole('combobox', { name: 'GitHub account' }));
    await userEvent.click(page.getByRole('option', { name: 'Work' }));
    await expect.element(search).not.toBeInTheDocument();
    expect(onAccountChange).toHaveBeenCalledExactlyOnceWith('work');
    expect(onOwnerChange).not.toHaveBeenCalled();

    await userEvent.click(trigger);
    await expect.element(search).toHaveFocus();
    await userEvent.type(search, 'org-249');
    await expect.poll(optionLabels).toEqual(['org-249']);
    await userEvent.keyboard('{Enter}');
    await expect.element(trigger).toHaveTextContent('org-249');
    expect(onOwnerChange).toHaveBeenCalledExactlyOnceWith('org-249');
  });
});
