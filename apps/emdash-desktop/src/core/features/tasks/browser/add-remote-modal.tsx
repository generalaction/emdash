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
import { useEffect, useRef, useState } from 'react';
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
import { useModalController, useOpenModal } from '@core/manifests/browser/modal-api';
import { DEFAULT_REMOTE_NAME } from '@core/primitives/git/api';
import { ConfirmButton } from '@core/primitives/keybindings/browser/confirm-button';
import { defineModal } from '@core/primitives/modals/react';
import { useCloseGuard } from '@core/primitives/modals/react/use-close-guard';
import type {
  ProviderAccountRef,
  ProviderAccountSummary,
} from '@core/primitives/provider-accounts/api';
import {
  accountsForRemoteUrl,
  ensureForgeRepository,
  linkRemoteAndPublish,
  type CreatedForgeRepository,
} from './add-remote-flow';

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
  // The forge repository this modal created, if a later step failed: a retry reuses it.
  const [createdRepository, setCreatedRepository] = useState<CreatedForgeRepository | null>(null);
  const accountSaveInFlight = useRef(false);
  // React state commits too late to stop a second click or Enter in the same tick.
  const submitInFlight = useRef(false);
  // Set once the remote was linked and kept but the publish was rejected: the only
  // remaining action is Done, since another attempt would fail on the existing remote.
  const [linkedWithoutPublish, setLinkedWithoutPublish] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useCloseGuard(isSubmitting);

  const resolvedAccount = useProjectAccount(projectId, provider, {
    repository: { kind: 'project' },
  });
  const { data: githubAccounts } = useAccounts('github');
  const { data: gitlabAccounts } = useAccounts('gitlab');
  const createOverride = accountOverride?.providerId === provider ? accountOverride : null;
  const accountId = (createOverride ?? resolvedAccount?.value)?.accountId ?? null;

  // Link Existing goes by the pasted URL's host, not by the Create tab's provider.
  const linkAccounts = accountsForRemoteUrl(
    [...(githubAccounts ?? []), ...(gitlabAccounts ?? [])],
    url
  );
  const linkProvider = linkAccounts[0]?.providerId === 'gitlab' ? 'gitlab' : 'github';
  const linkResolvedAccount = useProjectAccount(projectId, linkProvider, {
    repository: { kind: 'url', url },
  });
  const linkOverride =
    linkAccounts.find(
      (account) =>
        account.providerId === accountOverride?.providerId &&
        account.accountId === accountOverride.accountId
    ) ?? null;

  const strip =
    tab === 'create'
      ? {
          provider,
          resolved: resolvedAccount,
          accounts: provider === 'github' ? githubAccounts : gitlabAccounts,
          override: createOverride,
        }
      : {
          provider: linkProvider,
          resolved: linkResolvedAccount,
          accounts: linkAccounts.length > 0 ? linkAccounts : undefined,
          override: linkOverride,
        };
  const stripProviderName = strip.provider === 'github' ? 'GitHub' : 'GitLab';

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
          stored: { [account.providerId]: { kind: 'account', accountId: account.accountId } },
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
  // Linking a replacement under the pinned name restores the project's push destination.
  const selectedRemote =
    pushRemoteResolution?.provenance.kind === 'broken-setting'
      ? pushRemoteResolution.provenance.staleValue
      : (pushRemoteResolution?.value ?? DEFAULT_REMOTE_NAME);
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
    if (!isValid || submitInFlight.current || accountSaveInFlight.current) return;
    submitInFlight.current = true;
    setIsSubmitting(true);
    setError(null);

    try {
      if (!repositoryStore) throw new Error('Git repository is unavailable');
      if (!checkoutStore) throw new Error('Git checkout is unavailable');
      const credentialAccount: ProviderAccountRef | undefined =
        tab === 'create'
          ? accountId
            ? { providerId: provider, accountId }
            : undefined
          : linkOverride
            ? { providerId: linkOverride.providerId, accountId: linkOverride.accountId }
            : undefined;
      let remoteUrl = url.trim();
      if (tab === 'create') {
        if (!accountId) return;
        if (!owner) {
          setError(ownersErrorMessage ?? 'No repository owner available');
          return;
        }

        const ensured = await ensureForgeRepository(
          createdRepository,
          {
            provider,
            accountId,
            owner: owner.value,
            name: repositoryName.trim(),
            isPrivate: visibility === 'private',
          },
          async (request) => {
            const input = {
              name: request.name,
              owner: request.owner,
              isPrivate: request.isPrivate,
              accountId: request.accountId,
              initializeWithReadme: false,
            };
            const result =
              request.provider === 'gitlab'
                ? await (await getRepositoryClient()).gitLabCreate(input)
                : await (await getGithubClient()).createRepository(input);
            if (!result.success) {
              return { success: false, error: result.error ?? 'Failed to create repository' };
            }
            return {
              success: true,
              url:
                request.provider === 'gitlab' && 'cloneUrl' in result
                  ? result.cloneUrl
                  : 'repoUrl' in result
                    ? result.repoUrl
                    : undefined,
            };
          }
        );
        if (!ensured.success) {
          setError(ensured.error);
          return;
        }
        setCreatedRepository(ensured.repository);
        remoteUrl = ensured.repository.url;
      }

      const linked = await linkRemoteAndPublish({
        repository: repositoryStore,
        checkout: checkoutStore,
        remoteName: selectedRemote,
        url: remoteUrl,
        credentialAccount,
        isActive: () => mounted.current,
      });
      if (!linked.success) {
        if (linked.linked) setLinkedWithoutPublish(true);
        setError(
          tab === 'create' && !linked.remoteKept
            ? `${linked.error} The repository ${remoteUrl} was created; trying again reuses it.`
            : linked.error
        );
        return;
      }
      complete();
    } catch (e) {
      setError(toErrorMessage(e, 'An error occurred'));
    } finally {
      submitInFlight.current = false;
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
          {linkedWithoutPublish ? (
            <ConfirmButton variant="primary" onClick={() => complete()}>
              Done
            </ConfirmButton>
          ) : (
            <ConfirmButton
              variant="primary"
              onClick={() => void handleSubmit()}
              disabled={!isValid || isSubmitting || isSavingAccount}
            >
              {isSubmitting
                ? 'Adding...'
                : tab === 'create'
                  ? 'Create & Publish'
                  : 'Link & Publish'}
            </ConfirmButton>
          )}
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
                <p role="alert" className="text-xs text-destructive">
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
                <p className="text-xs text-destructive">{ownersErrorMessage}</p>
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

        {strip.resolved && strip.accounts ? (
          <ProviderIdentityStrip
            providerName={stripProviderName}
            providerIcon={
              strip.provider === 'github' ? (
                <Github className="size-4 text-foreground-muted" />
              ) : (
                <Gitlab className="size-4 text-foreground-muted" />
              )
            }
            actionLabel={tab === 'create' ? 'Creating as' : 'Using'}
            emptyState={{
              connect:
                tab === 'create'
                  ? `Connect a ${stripProviderName} account to continue.`
                  : 'Git operations will use your system credentials.',
              unavailable:
                tab === 'create'
                  ? `Choose a ${stripProviderName} account to continue.`
                  : 'Pick an account, or continue with system git credentials.',
              noMatch: 'No connected account matches this repository.',
            }}
            resolved={strip.resolved}
            accounts={strip.accounts}
            override={strip.override}
            persistence="per-action"
            accountRequired={tab === 'create'}
            disabled={isSavingAccount || isSubmitting}
            onSelect={(account, options) => void handleSelectAccount(account, options)}
            onConnect={() => void openIntegrationSetup({ integration: strip.provider })}
          />
        ) : null}

        {error && <p className="text-sm text-destructive">{error}</p>}
      </Dialog.Body>
    </ModalLayout>
  );
});

export const addRemoteModal = defineModal<void>()({
  id: 'addRemoteModal',
  component: AddRemoteModal,
});
