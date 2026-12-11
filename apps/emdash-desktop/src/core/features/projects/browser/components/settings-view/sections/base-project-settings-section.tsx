import type { GitBranchRef, GitRemote } from '@emdash/core/runtimes/git/api';
import { deriveWorktreePoolPath } from '@emdash/core/runtimes/workspace-registry/api';
import { Button, Field, Input, Select, Separator, Switch } from '@emdash/ui/react/primitives';
import { Folder } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { useState, type ReactNode } from 'react';
import {
  resolveRendererEffectiveSettings,
  useEffectiveSettingsInputs,
} from '@core/features/projects/api/browser/effective-settings/use-effective-settings';
import {
  getProjectStore,
  projectData,
} from '@core/features/projects/api/browser/stores/project-selectors';
import {
  BrokenSettingNotice,
  ProvenanceBadge,
  ProvenanceSourceLine,
  ResetProvenanceButton,
} from '@core/features/projects/contributions/browser/settings-provenance';
import type { ProvenanceFlavor } from '@core/features/projects/contributions/browser/settings-provenance-labels';
import { useAppSettingsKey } from '@core/features/settings/api/browser/use-app-settings-key';
import { ProjectBranchSelector } from '@core/features/source-control/contributions/browser/project-branch-selector';
import { RemoteSelector } from '@core/features/source-control/contributions/browser/remote-selector';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';
import { detectPlatformContext } from '@core/primitives/keybindings/api';
import type {
  AgentGitCredentialsSetting,
  Provenance,
  Resolved,
} from '@core/primitives/project-settings/api';
import {
  formatDefaultBranch,
  resolveBranchPrefix,
  resolveTmux,
} from '@core/primitives/project-settings/api';
import type { Project } from '@core/primitives/projects/api';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ProjectPlacementDomainSnapshot } from '../../../../api/project-settings-page';
import {
  formToStoredGitSettings,
  storedDefaultBranchToBranchRef,
  type FormUpdate,
  type GitIdentityFormState,
  type IntegrationAccountsFormState,
  type IssueFiltersFormState,
  type PlacementFormState,
} from '../project-settings-form-model';
import { IntegrationAccountsSection } from './integration-accounts-section';

const AGENT_GIT_CREDENTIALS_OPTIONS: { value: AgentGitCredentialsSetting; label: string }[] = [
  { value: 'effective-account', label: 'Effective account' },
  { value: 'system', label: 'System' },
  { value: 'none', label: 'None' },
];

type BaseProjectSettingsSectionProps = {
  projectId: string;
  gitIdentityForm: GitIdentityFormState;
  integrationAccountsForm: IntegrationAccountsFormState;
  issueFiltersForm: IssueFiltersFormState;
  placementForm: PlacementFormState;
  placement: ProjectPlacementDomainSnapshot;
  projectType: Project['type'];
  remotes: GitRemote[];
  worktreeDirectoryError: string | null;
  updateGitIdentity: FormUpdate<GitIdentityFormState>;
  updateIntegrationAccounts: FormUpdate<IntegrationAccountsFormState>;
  updateIssueFilters: FormUpdate<IssueFiltersFormState>;
  updatePlacement: FormUpdate<PlacementFormState>;
  hostActionReason: string | null;
  hostObservationKind: 'fresh' | 'stale' | 'unavailable';
};

/**
 * Per-field provenance treatment (spec: github-git-settings §9, prototype
 * Variant A): label + badge + reset affordance, source line for inferred
 * values, broken-setting warning below the label row. Provenance is resolved
 * over the *pending* form state so edits preview exactly what a save would
 * resolve to.
 */
function ProvenanceField({
  label,
  description,
  resolved,
  flavor = 'inferred',
  isExplicit,
  onReset,
  children,
}: {
  label: string;
  description: string;
  resolved: Resolved<unknown> | null;
  flavor?: ProvenanceFlavor;
  /** Whether the form currently holds an explicit value (shows the reset affordance). */
  isExplicit: boolean;
  onReset: () => void;
  children: ReactNode;
}) {
  const provenance: Provenance | null = resolved?.provenance ?? null;
  return (
    <Field.Root>
      <div className="flex items-center gap-2">
        <Field.Label>{label}</Field.Label>
        {provenance ? <ProvenanceBadge provenance={provenance} flavor={flavor} /> : null}
        {provenance && isExplicit ? (
          <ResetProvenanceButton flavor={flavor} onReset={onReset} />
        ) : null}
      </div>
      <Field.Description className="text-foreground-muted">{description}</Field.Description>
      {provenance?.kind === 'broken-setting' ? (
        <BrokenSettingNotice
          staleValue={provenance.staleValue}
          effectiveValue={brokenFallbackDisplay(resolved)}
        />
      ) : null}
      {children}
      {provenance ? <ProvenanceSourceLine provenance={provenance} /> : null}
    </Field.Root>
  );
}

function brokenFallbackDisplay(resolved: Resolved<unknown> | null): string | null {
  const value = resolved?.value ?? null;
  if (value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && 'branch' in value) {
    return formatDefaultBranch(value as { remote: string | null; branch: string });
  }
  return String(value);
}

export const BaseProjectSettingsSection = observer(function BaseProjectSettingsSection({
  projectId,
  gitIdentityForm,
  integrationAccountsForm,
  issueFiltersForm,
  placementForm,
  placement,
  projectType,
  remotes,
  worktreeDirectoryError,
  updateGitIdentity,
  updateIntegrationAccounts,
  updateIssueFilters,
  updatePlacement,
  hostActionReason,
  hostObservationKind,
}: BaseProjectSettingsSectionProps) {
  const inputs = useEffectiveSettingsInputs(projectId);
  const effective = inputs
    ? resolveRendererEffectiveSettings(
        inputs,
        formToStoredGitSettings({ gitIdentity: gitIdentityForm, placement: placementForm })
      )
    : null;
  const [isBrowsingWorktreeDirectory, setIsBrowsingWorktreeDirectory] = useState(false);
  const { value: appProjectSettings } = useAppSettingsKey('project');
  const effectiveBranchPrefix = resolveBranchPrefix({
    projectBranchPrefix: gitIdentityForm.branchPrefix,
    appBranchPrefix: appProjectSettings?.branchPrefix ?? '',
  });

  const inheritedWorktreeRoot =
    placement.layers.hostWorktreeRoot ?? placement.layers.builtInWorktreeRoot;
  const projectPath = projectData(getProjectStore(projectId))?.path ?? null;
  const effectiveWorktreeRoot = effective?.worktreeRoot.value ?? null;
  const effectiveTmux = resolveTmux({
    projectTmux: placementForm.tmux,
    hostTmux: placement.layers.hostTmux,
    appDefaultTmux: placement.layers.appDefaultTmux,
  });
  const tmuxSupported = projectType !== 'local' || detectPlatformContext().os !== 'windows';
  const derivedPoolPath =
    projectPath !== null && effectiveWorktreeRoot !== null
      ? deriveWorktreePoolPath({ worktreeRoot: effectiveWorktreeRoot, repoPath: projectPath })
      : null;

  const handleBrowseWorktreeDirectory = async () => {
    if (isBrowsingWorktreeDirectory) return;

    setIsBrowsingWorktreeDirectory(true);
    try {
      const result = await (
        await getHostClient()
      ).openSelectDirectoryDialog({
        title: 'Select worktree root',
        message: 'Choose the directory where worktrees should be created.',
        defaultPath:
          placementForm.worktreeDirectory || (effectiveWorktreeRoot ?? inheritedWorktreeRoot),
      });
      if (result) {
        updatePlacement('worktreeDirectory', result);
      }
    } finally {
      setIsBrowsingWorktreeDirectory(false);
    }
  };

  const effectiveDefaultBranchRef = storedDefaultBranchToBranchRef(
    effective?.defaultBranch.value ?? undefined,
    remotes
  );

  return (
    <>
      <IntegrationAccountsSection
        integrationAccountsForm={integrationAccountsForm}
        updateIntegrationAccounts={updateIntegrationAccounts}
        issueFiltersForm={issueFiltersForm}
        updateIssueFilters={updateIssueFilters}
        repositoryHost={
          inputs && effective
            ? (inputs.repoFacts.remotes.find((remote) => remote.name === effective.baseRemote.value)
                ?.host ?? null)
            : undefined
        }
      />

      {hostObservationKind === 'unavailable' ? (
        <Field.Root>
          <Field.Label>Worktree root</Field.Label>
          <Field.Description className="text-foreground-muted">
            {projectType === 'local'
              ? 'Worktree placement is unavailable until the local runtime is ready.'
              : 'Worktree placement is unavailable until this Project’s Machine is ready.'}
          </Field.Description>
        </Field.Root>
      ) : (
        <>
          <fieldset disabled={hostActionReason !== null} className="contents">
            <ProvenanceField
              label="Worktree root"
              description="Where task worktrees are created."
              resolved={hostActionReason ? null : (effective?.worktreeRoot ?? null)}
              flavor="inherited"
              isExplicit={placementForm.worktreeDirectory.trim() !== ''}
              onReset={() => updatePlacement('worktreeDirectory', '')}
            >
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Input
                    aria-invalid={worktreeDirectoryError ? true : undefined}
                    className={cn(worktreeDirectoryError ? 'pr-44' : undefined)}
                    placeholder={effectiveWorktreeRoot ?? inheritedWorktreeRoot}
                    value={placementForm.worktreeDirectory}
                    onChange={(e) => updatePlacement('worktreeDirectory', e.target.value)}
                  />
                  {worktreeDirectoryError ? (
                    <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-xs text-foreground-error">
                      {worktreeDirectoryError}
                    </span>
                  ) : null}
                </div>
                {projectType === 'local' ? (
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={isBrowsingWorktreeDirectory}
                    onClick={handleBrowseWorktreeDirectory}
                  >
                    <Folder data-icon="inline-start" className="size-4" />
                    Browse
                  </Button>
                ) : null}
              </div>
              {derivedPoolPath ? (
                <span className="text-xs text-foreground-muted">
                  Worktrees for this repository go in{' '}
                  <code className="font-mono break-all">{derivedPoolPath}</code>
                </span>
              ) : null}
            </ProvenanceField>
          </fieldset>
          {hostActionReason ? (
            <p role="status" className="text-xs text-foreground-muted">
              Worktree placement is {hostActionReason.toLocaleLowerCase()}
            </p>
          ) : null}
        </>
      )}

      <Separator />

      <ProvenanceField
        label="Default branch"
        description="The branch new tasks are created from by default."
        resolved={effective?.defaultBranch ?? null}
        isExplicit={gitIdentityForm.defaultBranch !== null}
        onReset={() => updateGitIdentity('defaultBranch', null)}
      >
        <ProjectBranchSelector
          projectId={projectId}
          value={gitIdentityForm.defaultBranch ?? effectiveDefaultBranchRef ?? undefined}
          onValueChange={(branch: GitBranchRef) => updateGitIdentity('defaultBranch', branch)}
        />
      </ProvenanceField>

      <Separator />

      <ProvenanceField
        label="Branch prefix"
        description="Added to the start of new task branch names. Leave empty for no prefix."
        resolved={effectiveBranchPrefix}
        flavor="inherited"
        isExplicit={gitIdentityForm.branchPrefix !== undefined}
        onReset={() => updateGitIdentity('branchPrefix', undefined)}
      >
        <Input
          aria-label="Branch prefix"
          placeholder="No prefix"
          value={effectiveBranchPrefix.value}
          onChange={(e) => updateGitIdentity('branchPrefix', e.target.value)}
        />
      </ProvenanceField>

      <Separator />

      <ProvenanceField
        label="Base remote"
        description="Used for fetching remote branches, choosing task base branches and targeting pull requests."
        resolved={effective?.baseRemote ?? null}
        isExplicit={gitIdentityForm.baseRemote.trim() !== ''}
        onReset={() => updateGitIdentity('baseRemote', '')}
      >
        <RemoteSelector
          remotes={remotes}
          value={gitIdentityForm.baseRemote || (effective?.baseRemote.value ?? '')}
          onValueChange={(value) => updateGitIdentity('baseRemote', value)}
          className="w-full"
        />
      </ProvenanceField>

      <Separator />

      <ProvenanceField
        label="Push remote"
        description="Used when publishing task branches and pushing commits."
        resolved={effective?.pushRemote ?? null}
        isExplicit={gitIdentityForm.pushRemote.trim() !== ''}
        onReset={() => updateGitIdentity('pushRemote', '')}
      >
        <RemoteSelector
          remotes={remotes}
          value={gitIdentityForm.pushRemote || (effective?.pushRemote.value ?? '')}
          onValueChange={(value) => updateGitIdentity('pushRemote', value)}
          className="w-full"
        />
      </ProvenanceField>

      <Separator />

      <Field.Root>
        <Field.Label>Git credentials</Field.Label>
        <Field.Description className="text-foreground-muted">
          Which git credentials this project uses. Effective account uses the account above for
          agent and terminal sessions and for Emdash's own pushes, pulls, and fetches. System uses
          your machine's credentials for both. None disables credential helpers in agent and
          terminal sessions; Emdash's own git operations still use the account above.
        </Field.Description>
        <Select.Root
          value={gitIdentityForm.agentGitCredentials}
          onValueChange={(value) => {
            if (!value) return;
            updateGitIdentity('agentGitCredentials', value as AgentGitCredentialsSetting);
          }}
        >
          <Select.Trigger className="w-full min-w-0">
            {AGENT_GIT_CREDENTIALS_OPTIONS.find(
              (option) => option.value === gitIdentityForm.agentGitCredentials
            )?.label ?? 'Effective account'}
          </Select.Trigger>
          <Select.Content align="start" alignItemWithTrigger={false} sideOffset={6}>
            {AGENT_GIT_CREDENTIALS_OPTIONS.map((option) => (
              <Select.Item key={option.value} value={option.value}>
                {option.label}
              </Select.Item>
            ))}
          </Select.Content>
        </Select.Root>
      </Field.Root>

      <Separator />

      <Field.Root orientation="horizontal">
        <div className="flex flex-1 flex-col gap-1">
          <div className="flex items-center gap-2">
            <Field.Label>Enable tmux</Field.Label>
            {tmuxSupported &&
            (hostObservationKind !== 'unavailable' || placementForm.tmux !== undefined) ? (
              <ProvenanceBadge provenance={effectiveTmux.provenance} flavor="inherited" />
            ) : null}
            {tmuxSupported && placementForm.tmux !== undefined ? (
              <ResetProvenanceButton
                flavor="inherited"
                onReset={() => updatePlacement('tmux', undefined)}
              />
            ) : null}
          </div>
          <Field.Description className="text-foreground-muted">
            {!tmuxSupported
              ? 'tmux is unavailable for local Windows sessions. Your stored preference is preserved.'
              : hostObservationKind === 'unavailable' && placementForm.tmux === undefined
                ? 'The inherited tmux value is unavailable. Choose a value to set a Project override.'
                : 'Run the agent session inside a tmux session.'}
          </Field.Description>
        </div>
        <Switch
          checked={
            !tmuxSupported
              ? false
              : hostObservationKind === 'unavailable'
                ? (placementForm.tmux ?? false)
                : effectiveTmux.value
          }
          disabled={!tmuxSupported}
          onCheckedChange={(checked) => updatePlacement('tmux', checked)}
        />
      </Field.Root>
    </>
  );
});
