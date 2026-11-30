import { Button, Spinner } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';
import {
  asAvailableProject,
  getProjectSettingsStore,
  getProjectStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { ProjectSettingsForm } from '@core/features/projects/browser/components/settings-view/project-settings-form';
import { getProjectLiveActionDisabledReason } from '@core/features/projects/contributions/browser/project-live-action-guard';
import { useConfirmDeleteProject } from '@core/features/projects/contributions/browser/use-confirm-delete-project';
import { projectViewDef } from '@core/features/projects/contributions/views';
import { useCurrentViewParams } from '@core/primitives/navigation/browser/navigation-hooks';
import type {
  Project,
  ReattachProjectWorkspaceError,
  ReattachProjectWorkspaceResult,
} from '@core/primitives/projects/api';
import type {
  ProjectDurableSettingsDomains,
  ProjectSettingsDomains,
} from '../../../api/project-settings-page';

export const SettingsPanel = observer(function SettingsPanel() {
  const {
    params: { projectId },
  } = useCurrentViewParams(projectViewDef);
  const context = asAvailableProject(getProjectStore(projectId));
  const store = getProjectSettingsStore(projectId);
  const confirmDeleteProject = useConfirmDeleteProject();
  const hostDomains = store?.hostDomains;
  const domains =
    store?.domains ??
    (store?.durableDomains ? unavailableSettingsDomains(store.durableDomains) : null);
  const configMigrations = store?.configMigrations;
  const hostActionReason = context
    ? (getProjectLiveActionDisabledReason(projectId) ??
      (hostDomains?.kind === 'unavailable'
        ? `Settings from this Project’s ${
            context.project.type === 'local' ? 'Local runtime' : 'Machine'
          } are unavailable until they finish loading.`
        : null))
    : null;

  // A workspace-not-found failure takes precedence over any cached data:
  // Resource.load() retains prior data when a refresh fails, so gating on
  // missing domains would keep rendering the stale form and hide recovery.
  if (store?.loadError?.type === 'workspace-not-found' && context) {
    return (
      <MissingWorkspaceRecovery
        key={projectId}
        project={context.project}
        loading={store.pageData.loading}
        onReattach={() => store.reattachWorkspace()}
        onRemove={() =>
          confirmDeleteProject({
            projectId,
            projectLabel: context.project.name,
          })
        }
      />
    );
  }

  if ((!domains || !configMigrations) && store?.pageData.error) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 px-6 py-10 text-center">
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">Could not load project settings</p>
          <p className="text-sm text-foreground-muted">{store.pageData.error}</p>
        </div>
        <Button
          type="button"
          variant="secondary"
          disabled={store.pageData.loading}
          onClick={() => void store.load()}
        >
          {store.pageData.loading ? 'Retrying…' : 'Retry'}
        </Button>
      </div>
    );
  }

  if (!context || !store || !domains || !configMigrations) {
    return (
      <div className="flex items-center justify-center py-10">
        <Spinner />
      </div>
    );
  }

  return (
    <ProjectSettingsForm
      key={projectId}
      projectId={projectId}
      projectType={context.project.type}
      domains={domains}
      configMigrations={configMigrations}
      hostActionReason={hostActionReason}
      hostObservationKind={hostDomains?.kind ?? 'unavailable'}
      onSuccess={() => {}}
      save={(s) => store.save(s)}
      writeConfigToRepo={(request) => store.writeConfigToRepo(request)}
      migrateProjectConfig={(request) => store.migrateProjectConfig(request)}
    />
  );
});

function MissingWorkspaceRecovery({
  project,
  loading,
  onReattach,
  onRemove,
}: {
  project: Project;
  loading: boolean;
  onReattach: () => Promise<ReattachProjectWorkspaceResult>;
  onRemove: () => Promise<void>;
}) {
  const [reattaching, setReattaching] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const busy = reattaching || loading;

  const runReattach = async () => {
    if (busy) return;
    setReattaching(true);
    setRecoveryError(null);
    try {
      const result = await onReattach();
      if (!result.success) {
        setRecoveryError(reattachErrorMessage(result.error));
      }
    } catch (error) {
      setRecoveryError(error instanceof Error ? error.message : String(error));
    } finally {
      setReattaching(false);
    }
  };

  return (
    <div className="flex flex-col items-center justify-center gap-4 px-6 py-10 text-center">
      <div className="flex max-w-md flex-col gap-1.5">
        <p className="text-sm font-medium">Project workspace record is missing</p>
        <p className="text-sm text-foreground-muted">
          Could not load project settings because this project’s workspace record is missing from
          the workspace registry. Re-attach the project to its folder to recreate the record, or
          remove the project.
        </p>
        <p className="font-mono text-xs break-all text-foreground-muted">{project.path}</p>
      </div>
      {recoveryError ? (
        <p role="alert" className="max-w-md text-xs text-foreground-error">
          {recoveryError}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" variant="primary" disabled={busy} onClick={() => void runReattach()}>
          {reattaching ? 'Re-attaching…' : 'Re-attach to folder'}
        </Button>
        <Button type="button" variant="destructive" disabled={busy} onClick={() => void onRemove()}>
          Remove project
        </Button>
      </div>
    </div>
  );
}

function reattachErrorMessage(error: ReattachProjectWorkspaceError): string {
  if (error.type === 'path-not-found') {
    return `Folder not found at ${error.path}. Restore the folder at this path and try again.`;
  }
  return error.message;
}

function unavailableSettingsDomains(
  durable: ProjectDurableSettingsDomains
): ProjectSettingsDomains {
  return {
    gitIdentity: durable.gitIdentity,
    integrationAccounts: durable.integrationAccounts,
    placement: {
      ...durable.placement,
      layers: {
        hostWorktreeRoot: null,
        builtInWorktreeRoot: '',
        homeDirectory: '',
        hostTmux: null,
        appDefaultTmux: false,
      },
      resolved: {
        worktreeRoot: { value: '', provenance: { kind: 'unresolvable' } },
        tmux: {
          value: durable.placement.stored.tmux ?? false,
          provenance:
            durable.placement.stored.tmux === undefined
              ? { kind: 'inferred', from: 'app default' }
              : { kind: 'set' },
        },
      },
    },
    lifecycle: {
      personal: {},
      team: {},
      resolved: {
        autoRunSetup: { value: false, from: 'built-in' },
        autoRunRun: { value: false, from: 'built-in' },
      },
      sources: { prepare: [], setup: [], run: [], teardown: [] },
      writeTargets: [],
    },
    fileHandling: {
      personal: {},
      team: {},
      resolved: { preservePatterns: { value: [], from: 'built-in' } },
      sources: [],
      writeTargets: [],
    },
    environment: {
      personal: {},
      resolved: { env: { value: {}, from: 'built-in' } },
    },
  };
}
