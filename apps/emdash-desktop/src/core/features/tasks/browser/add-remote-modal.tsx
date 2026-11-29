import { ComboboxPopover } from '@emdash/ui/react/components';
import {
  Dialog,
  Field,
  Input,
  Label,
  ModalLayout,
  RadioGroup,
  Select,
  ToggleGroup,
} from '@emdash/ui/react/primitives';
import { Github, Gitlab } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';
import { getGithubClient } from '@core/features/github/api/browser/client';
import { useProjectAccount } from '@core/features/integrations/api/browser/use-project-account';
import { useAccounts } from '@core/features/integrations/api/browser/use-provider-accounts';
import { ProviderIdentityStrip } from '@core/features/integrations/contributions/browser/provider-identity-strip';
import { getProjectSettingsStore } from '@core/features/projects/api/browser/stores/project-selectors';
import { BrokenSettingNotice } from '@core/features/projects/contributions/browser/settings-provenance';
import { repositoryNameError } from '@core/features/repository/api/browser/repository-name';
import { useRepositoryOwnerSelect } from '@core/features/repository/api/browser/use-repository-owner-select';
import { getRepositoryClient } from '@core/features/repository/api/client';
import {
  getGitCheckoutStore,
  getGitRepositoryStore,
} from '@core/features/source-control/api/browser/stores/source-control-selectors';
import {
  formatFetchErrorDetail,
  formatPushErrorDetail,
} from '@core/features/source-control/api/git-error-messages';
import { useModalController, useOpenModal } from '@core/manifests/browser/modal-api';
import { DEFAULT_REMOTE_NAME } from '@core/primitives/git/api';
import { ConfirmButton } from '@core/primitives/keybindings/browser/confirm-button';
import { defineModal } from '@core/primitives/modals/react';
import type {
  ProviderAccountRef,
  ProviderAccountSummary,
} from '@core/primitives/provider-accounts/api';

export type AddRemoteModalArgs = {
  projectId: string;
  projectName: string;
  workspaceId: string;
};

type Tab = 'create' | 'link';

function toErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'string' && error.length > 0) return error;
  if (error instanceof Error && error.message.length > 0) return error.message;
  return fallback;
}

export const AddRemoteModal = observer(function AddRemoteModal({
  projectId,
  projectName,
  workspaceId,
}: AddRemoteModalArgs) {
  const { complete } = useModalController('addRemoteModal');
  const openIntegrationSetup = useOpenModal('integrationSetupModal');
  const [tab, setTab] = useState<Tab>('create');
  const [provider, setProvider] = useState<'github' | 'gitlab'>('github');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [repositoryName, setRepositoryName] = useState(projectName);
  const [visibility, setVisibility] = useState<'public' | 'private'>('private');
  const [url, setUrl] = useState('');
  const [accountOverride, setAccountOverride] = useState<ProviderAccountSummary | null>(null);
  const [isSavingAccount, setIsSavingAccount] = useState(false);
  const accountSaveInFlight = useRef(false);

  const resolvedAccount = useProjectAccount(projectId, provider, {
    repository: { kind: 'project' },
  });
  const { data: accounts } = useAccounts(provider);
  const actingAccount = accountOverride ?? resolvedAccount?.value ?? null;
  const accountId = actingAccount?.accountId ?? null;

  const handleSelectAccount = async (
    account: ProviderAccountSummary,
    { remember }: { remember: boolean }
  ) => {
    if (accountSaveInFlight.current || isSubmitting) return;
    setAccountOverride(account);
    if (!remember) return;
    accountSaveInFlight.current = true;
    setIsSavingAccount(true);
    setError(null);
    try {
      const settings = getProjectSettingsStore(projectId);
      if (!settings) throw new Error('Project settings are unavailable.');
      const result = await settings.save({
        integrationAccounts: {
          stored: { [provider]: { kind: 'account', accountId: account.accountId } },
        },
      });
      if (!result.success) throw new Error('Could not remember the selected account.');
    } catch {
      setError(
        'Could not remember this account for the project. It is still selected for this action.'
      );
    } finally {
      accountSaveInFlight.current = false;
      setIsSavingAccount(false);
    }
  };

  const {
    owners,
    owner,
    isLoading: ownersLoading,
    errorMessage: ownersErrorMessage,
    handleOwnerChange,
  } = useRepositoryOwnerSelect(provider, accountId);
  const repositoryStore = getGitRepositoryStore(projectId);
  const checkoutStore = getGitCheckoutStore(workspaceId);
  const pushRemoteResolution = repositoryStore?.effectiveGitSettings.pushRemote ?? null;
  // The effective push remote when one resolves; otherwise this modal is
  // creating the repository's first remote, and DEFAULT_REMOTE_NAME is the
  // conventional name for a brand-new remote (a naming default, not
  // resolution).
  const selectedRemote = repositoryStore?.pushRemote?.name ?? DEFAULT_REMOTE_NAME;
  const nameError = repositoryNameError(provider, repositoryName);
  const canSubmitCreateRepository =
    accountId !== null &&
    !ownersLoading &&
    !ownersErrorMessage &&
    repositoryName.trim().length > 0 &&
    !nameError &&
    !!owner;
  const isValid = tab === 'create' ? canSubmitCreateRepository : url.trim().length > 0;

  const handleSubmit = async () => {
    if (!isValid || isSubmitting || accountSaveInFlight.current) return;
    setIsSubmitting(true);
    setError(null);

    try {
      const credentialAccount: ProviderAccountRef | undefined =
        tab === 'create' && accountId ? { providerId: provider, accountId } : undefined;
      if (tab === 'create') {
        if (!accountId) return;
        if (!owner) {
          setError(ownersErrorMessage ?? 'No repository owner available');
          return;
        }

        const result =
          provider === 'gitlab'
            ? await (
                await getRepositoryClient()
              ).gitLabCreate({
                name: repositoryName.trim(),
                owner: owner.value,
                isPrivate: visibility === 'private',
                accountId,
                initializeWithReadme: false,
              })
            : await (
                await getGithubClient()
              ).createRepository({
                name: repositoryName.trim(),
                owner: owner.value,
                isPrivate: visibility === 'private',
                accountId,
                initializeWithReadme: false,
              });

        if (!result.success) {
          setError(result.error ?? 'Failed to create repository');
          return;
        }

        const repositoryUrl =
          provider === 'gitlab' && 'cloneUrl' in result
            ? result.cloneUrl
            : 'repoUrl' in result
              ? result.repoUrl
              : undefined;
        if (typeof repositoryUrl !== 'string' || !repositoryUrl) {
          setError('Created repository did not include a remote URL');
          return;
        }

        if (!repositoryStore) throw new Error('Git repository is unavailable');
        const addRemoteResult = await repositoryStore.addRemote(selectedRemote, repositoryUrl);

        if (!addRemoteResult.success) {
          setError(toErrorMessage(addRemoteResult.error, 'Failed to add remote'));
          return;
        }
      } else {
        if (!repositoryStore) throw new Error('Git repository is unavailable');
        const addRemoteResult = await repositoryStore.addRemote(selectedRemote, url.trim());

        if (!addRemoteResult.success) {
          setError(toErrorMessage(addRemoteResult.error, 'Failed to add remote'));
          return;
        }
      }

      if (!repositoryStore) throw new Error('Git repository is unavailable');
      const fetchResult = await repositoryStore.fetchRemote(credentialAccount);
      if (!fetchResult.success) {
        setError(`Failed to fetch remote: ${formatFetchErrorDetail(fetchResult.error)}`);
        return;
      }

      if (!checkoutStore) throw new Error('Git checkout is unavailable');
      const publishResult = await checkoutStore.publishCurrentBranch(credentialAccount);
      if (!publishResult.success) {
        if (publishResult.error.type === 'rejected') {
          repositoryStore?.refreshLocal();
          repositoryStore?.refreshRemote();
          setError(
            'Remote already has commits. Linking succeeded, but integrating histories must be resolved manually.'
          );
          return;
        }
        setError(`Failed to publish branch: ${formatPushErrorDetail(publishResult.error)}`);
        return;
      }

      repositoryStore?.refreshLocal();
      repositoryStore?.refreshRemote();
      complete();
    } catch (e) {
      setError(toErrorMessage(e, 'An error occurred'));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <ModalLayout
      header={
        <Dialog.Header>
          <Dialog.Title>Add Remote</Dialog.Title>
        </Dialog.Header>
      }
      footer={
        <Dialog.Footer>
          <ConfirmButton
            variant="primary"
            onClick={() => void handleSubmit()}
            disabled={!isValid || isSubmitting || isSavingAccount}
          >
            {isSubmitting ? 'Adding...' : tab === 'create' ? 'Create & Publish' : 'Link & Publish'}
          </ConfirmButton>
        </Dialog.Footer>
      }
    >
      <Dialog.Body className="gap-4">
        <ToggleGroup.Root
          className="flex w-full"
          value={[tab]}
          onValueChange={([v]) => {
            if (v) setTab(v as Tab);
          }}
        >
          <ToggleGroup.Item className="flex-1" value="create">
            Create Repository
          </ToggleGroup.Item>
          <ToggleGroup.Item className="flex-1" value="link">
            Link Existing
          </ToggleGroup.Item>
        </ToggleGroup.Root>

        {tab === 'create' && (
          <Field.Group>
            <Field.Root>
              <Field.Label>Provider</Field.Label>
              <Select.Root
                value={provider}
                onValueChange={(value) => {
                  setProvider(value as 'github' | 'gitlab');
                  setAccountOverride(null);
                }}
              >
                <Select.Trigger
                  appearance="input"
                  className="w-full"
                  aria-label="Repository provider"
                >
                  {provider === 'github' ? 'GitHub' : 'GitLab'}
                </Select.Trigger>
                <Select.Content>
                  <Select.Item value="github">GitHub</Select.Item>
                  <Select.Item value="gitlab">GitLab</Select.Item>
                </Select.Content>
              </Select.Root>
            </Field.Root>
            <Field.Root>
              <Field.Label>Repository Name</Field.Label>
              <Input
                autoFocus
                value={repositoryName}
                aria-invalid={!!nameError}
                onChange={(e) => setRepositoryName(e.target.value)}
              />
              {nameError && (
                <p role="alert" className="text-destructive text-xs">
                  {nameError}
                </p>
              )}
            </Field.Root>
            <Field.Root>
              <Field.Label>Owner</Field.Label>
              <ComboboxPopover
                items={owners}
                value={owner?.value ?? null}
                onValueChange={(next) => {
                  const match = owners.find((o) => o.value === next);
                  if (match) handleOwnerChange(match);
                }}
                itemToKey={(o) => o.value}
                itemToLabel={(o) => o.label}
                renderTrigger={(selected) => selected?.label ?? 'Select owner'}
                renderItem={(o) => o.label}
                appearance="input"
                className="w-full"
              />
              {ownersErrorMessage && (
                <p className="text-destructive text-xs">{ownersErrorMessage}</p>
              )}
            </Field.Root>
            <Field.Root>
              <Field.Label>Visibility</Field.Label>
              <RadioGroup.Root
                value={visibility}
                onValueChange={(v) => setVisibility(v as 'public' | 'private')}
              >
                <Label className="flex cursor-pointer items-center gap-3 font-normal">
                  <RadioGroup.Item value="private" />
                  Private
                </Label>
                <Label className="flex cursor-pointer items-center gap-3 font-normal">
                  <RadioGroup.Item value="public" />
                  Public
                </Label>
              </RadioGroup.Root>
            </Field.Root>
          </Field.Group>
        )}

        {tab === 'link' && (
          <Field.Group>
            <Field.Root>
              <Field.Label>Remote URL</Field.Label>
              <Input
                autoFocus
                placeholder="https://git.example.com/owner/repo.git"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </Field.Root>
          </Field.Group>
        )}

        {pushRemoteResolution?.provenance.kind === 'broken-setting' ? (
          <BrokenSettingNotice
            staleValue={pushRemoteResolution.provenance.staleValue}
            effectiveValue={pushRemoteResolution.value}
          />
        ) : null}

        {resolvedAccount && accounts ? (
          <ProviderIdentityStrip
            providerName={provider === 'github' ? 'GitHub' : 'GitLab'}
            providerIcon={
              provider === 'github' ? (
                <Github className="size-4 text-foreground-muted" />
              ) : (
                <Gitlab className="size-4 text-foreground-muted" />
              )
            }
            actionLabel={tab === 'create' ? 'Creating as' : 'Using'}
            emptyState={{
              connect:
                tab === 'create'
                  ? `Connect a ${provider === 'github' ? 'GitHub' : 'GitLab'} account to continue.`
                  : 'Git operations will use your system credentials.',
              unavailable:
                tab === 'create'
                  ? `Choose a ${provider === 'github' ? 'GitHub' : 'GitLab'} account to continue.`
                  : 'Pick an account, or continue with system git credentials.',
              noMatch: 'No connected account matches this repository.',
            }}
            resolved={resolvedAccount}
            accounts={accounts}
            override={accountOverride}
            persistence="per-action"
            accountRequired={tab === 'create'}
            disabled={isSavingAccount || isSubmitting}
            onSelect={(account, options) => void handleSelectAccount(account, options)}
            onConnect={() => void openIntegrationSetup({ integration: provider })}
          />
        ) : null}

        {error && <p className="text-destructive text-sm">{error}</p>}
      </Dialog.Body>
    </ModalLayout>
  );
});

export const addRemoteModal = defineModal<void>()({
  id: 'addRemoteModal',
  component: AddRemoteModal,
});
