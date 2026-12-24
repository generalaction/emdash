import { Combobox, TriggerButton } from '@emdash/ui/react/primitives';
import { GithubIcon, GitlabIcon } from 'lucide-react';
import { useState } from 'react';
import type { ProviderAccountSummary } from '@core/primitives/provider-accounts/api/provider-account-summary';
import { ProviderAccountSelect } from '@core/primitives/provider-accounts/browser/account-select';

export interface OwnerOption {
  value: string;
  label: string;
  avatarUrl: string;
}

export function OwnerSelector({
  owners,
  owner,
  accounts,
  selectedAccount,
  onOwnerChange,
  onAccountChange,
  provider,
}: {
  owners: OwnerOption[];
  owner: OwnerOption | null;
  accounts: ProviderAccountSummary[];
  selectedAccount: ProviderAccountSummary | null;
  onOwnerChange: (owner: OwnerOption) => void;
  onAccountChange: (accountId: string) => void;
  provider: 'github' | 'gitlab';
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();
  const matchingOwners = owners.filter((item) =>
    item.label.toLowerCase().includes(normalizedQuery)
  );

  return (
    <Combobox.Root
      items={matchingOwners}
      // Base UI's own filter keeps the old query when reopened during the close animation.
      filter={null}
      inputValue={query}
      onInputValueChange={setQuery}
      value={owner}
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setQuery('');
        setOpen(nextOpen);
      }}
      onValueChange={(nextOwner: OwnerOption | null) => {
        if (!nextOwner) return;
        onOwnerChange(nextOwner);
        setOpen(false);
      }}
      isItemEqualToValue={(a: OwnerOption, b: OwnerOption) => a.value === b.value}
      autoHighlight
    >
      <Combobox.Trigger
        render={
          <TriggerButton
            appearance="input"
            size="base"
            tone="neutral"
            className="w-full justify-between"
            aria-label="Repository owner"
          />
        }
      >
        <span className="min-w-0 truncate">{owner?.label ?? 'Choose owner'}</span>
      </Combobox.Trigger>
      <Combobox.Content align="start" sideOffset={6} style={{ minWidth: '20rem' }}>
        <div className="flex items-center justify-between gap-3 px-2 py-1.5">
          <span className="text-xs text-foreground-muted">Choose</span>
          <div className="min-w-0" onKeyDown={(event) => event.stopPropagation()}>
            <ProviderAccountSelect
              providerName={provider === 'github' ? 'GitHub' : 'GitLab'}
              accounts={accounts}
              selectedAccount={selectedAccount}
              onAccountChange={onAccountChange}
              fallbackIcon={
                provider === 'github' ? (
                  <GithubIcon className="size-full text-foreground-muted" />
                ) : (
                  <GitlabIcon className="size-full text-foreground-muted" />
                )
              }
            />
          </div>
        </div>
        <Combobox.Separator />
        <Combobox.Input showTrigger={false} placeholder="Search owners..." />
        <Combobox.Empty>No owners found.</Combobox.Empty>
        <Combobox.List>
          {(item: OwnerOption) => (
            <Combobox.Item key={item.value} value={item}>
              <span className="flex min-w-0 items-center gap-2">
                {item.avatarUrl ? (
                  <img
                    src={item.avatarUrl}
                    alt={item.label}
                    className="size-4 shrink-0 rounded-full"
                  />
                ) : provider === 'github' ? (
                  <GithubIcon className="size-4 shrink-0 text-foreground-muted" />
                ) : (
                  <GitlabIcon className="size-4 shrink-0 text-foreground-muted" />
                )}
                <span className="min-w-0 truncate">{item.label}</span>
              </span>
            </Combobox.Item>
          )}
        </Combobox.List>
      </Combobox.Content>
    </Combobox.Root>
  );
}
