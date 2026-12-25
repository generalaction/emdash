import type { GitRemote } from '@emdash/core/runtimes/git/api';
import type { Result } from '@emdash/shared';
import { Field } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import type {
  MigrateProjectConfigRequest,
  ProjectConfigMigration,
  WriteProjectConfigRequest,
} from '@core/primitives/project-settings/api';
import type { Project } from '@core/primitives/projects/api';
import type { ProjectHostObservation } from '../../../api/host-observation';
import type {
  MigrateProjectConfigResult,
  ProjectSettingsDomainPatch,
  ProjectSettingsDomains,
  ProjectSettingsError,
  ProjectSettingsPage,
} from '../../../api/project-settings-page';
import { ProjectSettingsFooter } from './project-settings-footer';
import { BaseProjectSettingsSection } from './sections/base-project-settings-section';
import { ShareableSettingsSection } from './sections/shareable-project-settings-section';
import type { TeamConfigApprovalActions } from './team-config-approval';
import { useProjectSettingsForm } from './use-project-settings-form';

export interface ProjectSettingsFormProps extends TeamConfigApprovalActions {
  projectId: string;
  projectType: Project['type'];
  domains: ProjectSettingsDomains;
  configMigrations: ProjectConfigMigration[];
  hostActionReason: string | null;
  hostObservationKind: ProjectHostObservation<unknown>['kind'];
  onSuccess: () => void;
  save: (
    patch: ProjectSettingsDomainPatch
  ) => Promise<Result<ProjectSettingsPage, ProjectSettingsError>>;
  writeConfigToRepo: (
    request: WriteProjectConfigRequest
  ) => Promise<Result<ProjectSettingsPage, ProjectSettingsError>>;
  migrateProjectConfig: (
    request: MigrateProjectConfigRequest
  ) => Promise<Result<MigrateProjectConfigResult, ProjectSettingsError>>;
}

const EMPTY_REMOTES: GitRemote[] = [];

export const ProjectSettingsForm = observer(function ProjectSettingsForm({
  projectId,
  projectType,
  domains,
  configMigrations,
  hostActionReason,
  hostObservationKind,
  onSuccess,
  save,
  writeConfigToRepo,
  migrateProjectConfig,
  approveTeamConfig,
  revokeTeamConfigApproval,
}: ProjectSettingsFormProps) {
  const repo = getGitRepositoryStore(projectId);
  const remotes = repo?.remotes ?? EMPTY_REMOTES;
  const formModel = useProjectSettingsForm({
    domains,
    remotes,
    configMigrations,
    onSuccess,
    save,
    writeConfigToRepo,
    migrateProjectConfig,
  });

  return (
    <div className="flex w-full flex-col">
      <div className="px-0.5 py-2">
        {hostObservationKind === 'stale' ? (
          <p role="status" className="pb-2 text-xs text-foreground-muted">
            {projectType === 'local'
              ? 'Repository-backed settings may be out of date while the local runtime is unavailable.'
              : 'Repository-backed settings may be out of date while this Project’s Machine is unavailable.'}
          </p>
        ) : null}
        <Field.Group>
          <BaseProjectSettingsSection
            projectId={projectId}
            gitIdentityForm={formModel.form.gitIdentity}
            integrationAccountsForm={formModel.form.integrationAccounts}
            placementForm={formModel.form.placement}
            placement={domains.placement}
            projectType={projectType}
            remotes={remotes}
            worktreeDirectoryError={formModel.worktreeDirectoryError}
            updateGitIdentity={formModel.updateGitIdentity}
            updateIntegrationAccounts={formModel.updateIntegrationAccounts}
            updatePlacement={formModel.updatePlacement}
            hostActionReason={hostActionReason}
            hostObservationKind={hostObservationKind}
          />
          {hostObservationKind === 'unavailable' ? (
            <div
              role="status"
              className="border-t border-border py-6 text-sm text-foreground-muted"
            >
              {projectType === 'local'
                ? 'Repository-backed settings are unavailable until the local runtime is ready.'
                : 'Repository-backed settings are unavailable until this Project’s Machine is ready.'}
            </div>
          ) : (
            <ShareableSettingsSection
              lifecycleForm={formModel.form.lifecycle}
              fileHandlingForm={formModel.form.fileHandling}
              environmentForm={formModel.form.environment}
              environmentError={formModel.environmentError}
              updateLifecycle={formModel.updateLifecycle}
              updateFileHandling={formModel.updateFileHandling}
              updateEnvironment={formModel.updateEnvironment}
              getOverrideSources={formModel.getOverrideSources}
              lifecycle={domains.lifecycle}
              fileHandling={domains.fileHandling}
              configMigrations={formModel.configMigrations}
              importDisabled={formModel.importDisabled}
              openImportConfigModal={formModel.openImportConfigModal}
              hostActionReason={hostActionReason}
              approveTeamConfig={approveTeamConfig}
              revokeTeamConfigApproval={revokeTeamConfigApproval}
            />
          )}
        </Field.Group>
      </div>
      <ProjectSettingsFooter
        dirty={formModel.dirty}
        invalid={formModel.environmentError !== null}
        saveStatus={formModel.saveStatus}
        canShareConfig={formModel.canShareConfig}
        shareDisabled={formModel.shareDisabled}
        hostActionReason={hostActionReason}
        onShare={formModel.openShareConfigModal}
        onUndo={formModel.handleUndo}
        onSave={() => void formModel.handleSave()}
      />
    </div>
  );
});
