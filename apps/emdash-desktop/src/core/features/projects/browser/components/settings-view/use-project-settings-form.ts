import type { GitRemote } from '@emdash/core/runtimes/git/api';
import { err, type Result } from '@emdash/shared';
import { useToast } from '@emdash/ui/react/primitives';
import { comparer } from 'mobx';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import {
  type MigrateProjectConfigRequest,
  type ProjectConfigMigration,
  type ShareableProjectSettingsWriteField,
  type WriteProjectConfigRequest,
} from '@core/primitives/project-settings/api';
import type {
  MigrateProjectConfigResult,
  ProjectSettingsDomainPatch,
  ProjectSettingsDomains,
  ProjectSettingsError,
  ProjectSettingsPage,
} from '../../../api/project-settings-page';
import type { ProjectSettingsSaveStatus } from './project-settings-footer';
import {
  areFormStatesEqual,
  formToProjectSettingsDomainPatch,
  getAvailableWriteFields,
  normalizeShareableFieldValue,
  projectSettingsDomainsToForm,
  shareableFieldFormValue,
  type FileHandlingFormState,
  type EnvironmentFormState,
  type FormFieldPath,
  type FormSection,
  type FormState,
  type FormUpdate,
  type GitIdentityFormState,
  type IntegrationAccountsFormState,
  type LifecycleFormState,
  type PlacementFormState,
} from './project-settings-form-model';
import { projectConfigTargetValue } from './share-project-config-modal';
import { DEFAULT_WRITE_FIELDS } from './shareable-project-settings-fields';

type UseProjectSettingsFormArgs = {
  domains: ProjectSettingsDomains;
  remotes: GitRemote[];
  configMigrations: ProjectConfigMigration[];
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
};

type FormSnapshot = {
  baseline: FormState;
  form: FormState;
  savedForm: FormState;
  touchedFields: ReadonlySet<FormFieldPath>;
};

function resolveFormSnapshot(snapshot: FormSnapshot, baseline: FormState): FormSnapshot {
  if (snapshot.baseline === baseline) return snapshot;
  if (!areFormStatesEqual(snapshot.form, snapshot.savedForm)) return snapshot;
  if (areFormStatesEqual(snapshot.baseline, baseline)) return snapshot;
  return { baseline, form: baseline, savedForm: baseline, touchedFields: new Set() };
}

function splitFormFieldPath(path: FormFieldPath): [FormSection, string] {
  const dot = path.indexOf('.');
  return [path.slice(0, dot) as FormSection, path.slice(dot + 1)];
}

function readFormField(form: FormState, path: FormFieldPath): unknown {
  const [section, key] = splitFormFieldPath(path);
  const value = (form[section] as Record<string, unknown>)[key];
  // Only provider choices use a null tombstone for an absent (inherited) value.
  return section === 'integrationAccounts' ? (value ?? null) : value;
}

function writeFormField(form: FormState, path: FormFieldPath, value: unknown): FormState {
  const [section, key] = splitFormFieldPath(path);
  return { ...form, [section]: { ...form[section], [key]: value } };
}

/**
 * Rebases the form onto the saved page while keeping fields the user edited after the
 * save was submitted. Updates replace field values, so a value that differs from the
 * submitted form was edited while the save was in flight.
 */
function rebaseAfterSave(
  current: FormSnapshot,
  submitted: FormState,
  saved: FormState,
  baseline: FormState
): FormSnapshot {
  const editedDuringSave = [...current.touchedFields].filter((path) => {
    const value = readFormField(current.form, path);
    return (
      !comparer.structural(value, readFormField(submitted, path)) &&
      !comparer.structural(value, readFormField(saved, path))
    );
  });
  const form = editedDuringSave.reduce(
    (next, path) => writeFormField(next, path, readFormField(current.form, path)),
    saved
  );
  return { baseline, form, savedForm: saved, touchedFields: new Set(editedDuringSave) };
}

export function useProjectSettingsForm({
  domains,
  remotes,
  configMigrations,
  onSuccess,
  save,
  writeConfigToRepo,
  migrateProjectConfig,
}: UseProjectSettingsFormArgs) {
  const openShareProjectConfigModal = useOpenModal('shareProjectConfigModal');
  const openProjectConfigImportModal = useOpenModal('projectConfigImportModal');
  const { toast } = useToast();
  const baseline = useMemo(
    () => projectSettingsDomainsToForm(domains, remotes),
    [domains, remotes]
  );
  const [formSnapshot, setFormSnapshot] = useState<FormSnapshot>({
    baseline,
    form: baseline,
    savedForm: baseline,
    touchedFields: new Set(),
  });
  const [saveStatus, setSaveStatus] = useState<ProjectSettingsSaveStatus>('idle');
  const [hasFailedSave, setHasFailedSave] = useState(false);
  const [worktreeDirectoryError, setWorktreeDirectoryError] = useState<string | null>(null);

  const inFlight = useRef(false);
  const live = useRef<{
    baseline: FormState;
    domains: ProjectSettingsDomains;
    remotes: GitRemote[];
  } | null>(null);
  useLayoutEffect(() => {
    live.current = { baseline, domains, remotes };
    return () => {
      live.current = null;
    };
  }, [baseline, domains, remotes]);

  // A failure can follow a partial write. Keep the entire patch retryable even if
  // reverting to the old baseline would normally make the form look clean.
  const retryPending = hasFailedSave && formSnapshot.touchedFields.size > 0;
  const resolvedSnapshot =
    saveStatus === 'saving' || retryPending
      ? formSnapshot
      : resolveFormSnapshot(formSnapshot, baseline);
  if (resolvedSnapshot !== formSnapshot) {
    setFormSnapshot(resolvedSnapshot);
    setWorktreeDirectoryError(null);
  }
  const { form, savedForm } = resolvedSnapshot;
  const writeTargets = domains.lifecycle.writeTargets;
  const availableWriteFields = getAvailableWriteFields(savedForm);
  const defaultSelectedWriteFields = availableWriteFields.filter((field) =>
    DEFAULT_WRITE_FIELDS.includes(field)
  );
  const dirty = retryPending || !areFormStatesEqual(form, savedForm);
  const canShareConfig = availableWriteFields.length > 0 && writeTargets.length > 0;
  const shareDisabled = dirty || saveStatus === 'saving';
  const canImportConfig = configMigrations.length > 0;
  const importDisabled = dirty || saveStatus === 'saving';
  const initialWriteTarget = writeTargets[0]
    ? projectConfigTargetValue(writeTargets[0])
    : 'project:repository';

  const updateSection = useCallback(
    <S extends FormSection, K extends keyof FormState[S]>(
      section: S,
      key: K,
      value: FormState[S][K]
    ) => {
      setFormSnapshot((current) => ({
        ...current,
        form: {
          ...current.form,
          [section]: { ...current.form[section], [key]: value },
        },
        touchedFields: new Set([
          ...current.touchedFields,
          `${section}.${String(key)}` as FormFieldPath,
        ]),
      }));
      setSaveStatus((current) => (current === 'saving' ? current : 'idle'));
      if (section === 'placement' && key === 'worktreeDirectory') {
        setWorktreeDirectoryError(null);
      }
    },
    []
  );
  const updateLifecycle = useCallback<FormUpdate<LifecycleFormState>>(
    (key, value) => updateSection('lifecycle', key, value),
    [updateSection]
  );
  const updateFileHandling = useCallback<FormUpdate<FileHandlingFormState>>(
    (key, value) => updateSection('fileHandling', key, value),
    [updateSection]
  );
  const updateEnvironment = useCallback<FormUpdate<EnvironmentFormState>>(
    (key, value) => updateSection('environment', key, value),
    [updateSection]
  );
  const updateGitIdentity = useCallback<FormUpdate<GitIdentityFormState>>(
    (key, value) => updateSection('gitIdentity', key, value),
    [updateSection]
  );
  const updateJiraSync = useCallback<FormUpdate<FormState['jiraSync']>>(
    (key, value) => updateSection('jiraSync', key, value),
    [updateSection]
  );
  const updatePlacement = useCallback<FormUpdate<PlacementFormState>>(
    (key, value) => updateSection('placement', key, value),
    [updateSection]
  );
  const updateIntegrationAccounts = useCallback<FormUpdate<IntegrationAccountsFormState>>(
    (providerId, value) => updateSection('integrationAccounts', providerId, value),
    [updateSection]
  );

  const getOverrideSources = useCallback(
    (field: ShareableProjectSettingsWriteField) => {
      const formValue = normalizeShareableFieldValue(field, shareableFieldFormValue(form, field));
      if (!formValue) return [];
      const sources =
        field === 'preservePatterns'
          ? domains.fileHandling.sources.map((source) => ({
              ...source,
              value: source.value.join('\n'),
            }))
          : domains.lifecycle.sources[
              field.slice('scripts.'.length) as 'prepare' | 'setup' | 'run' | 'teardown'
            ];
      return sources.filter(
        (source) => normalizeShareableFieldValue(field, source.value) !== formValue
      );
    },
    [domains, form]
  );

  const handleSave = useCallback(async () => {
    if (inFlight.current || !live.current) return;
    inFlight.current = true;
    setSaveStatus('saving');

    const submittedForm = form;
    const result = await save(
      formToProjectSettingsDomainPatch(submittedForm, resolvedSnapshot.touchedFields)
    ).catch(() => err({ type: 'error' }));

    inFlight.current = false;
    const latest = live.current;
    if (!latest) return; // The keyed project form unmounted.
    if (result.success) {
      const canonicalForm = projectSettingsDomainsToForm(
        mergeProjectSettingsPage(result.data, latest.domains),
        latest.remotes
      );
      setWorktreeDirectoryError(null);
      setFormSnapshot((current) =>
        rebaseAfterSave(current, submittedForm, canonicalForm, latest.baseline)
      );
      setHasFailedSave(false);
      setSaveStatus('saved');
      onSuccess();
      return;
    }

    setHasFailedSave(true);
    if (result.error.type === 'invalid-worktree-directory') {
      setWorktreeDirectoryError('Invalid worktree directory');
      setSaveStatus('idle');
      return;
    }

    setWorktreeDirectoryError(null);
    setSaveStatus('error');
  }, [form, onSuccess, resolvedSnapshot.touchedFields, save]);

  const openShareConfigModal = useCallback(() => {
    if (!canShareConfig || shareDisabled) return;
    void openShareProjectConfigModal({
      availableFields: availableWriteFields,
      defaultFields: defaultSelectedWriteFields,
      initialTarget: initialWriteTarget,
      targets: writeTargets,
      writeConfigToRepo,
    }).then((outcome) => {
      if (!outcome.success) return;
      const nextForm = projectSettingsDomainsToForm(
        mergeProjectSettingsPage(outcome.data.page, domains),
        remotes
      );
      setFormSnapshot({
        baseline: nextForm,
        form: nextForm,
        savedForm: nextForm,
        touchedFields: new Set(),
      });
      toast('Team config shared', { description: '.emdash.json was written successfully.' });
      onSuccess();
    });
  }, [
    availableWriteFields,
    canShareConfig,
    defaultSelectedWriteFields,
    domains,
    initialWriteTarget,
    onSuccess,
    openShareProjectConfigModal,
    remotes,
    shareDisabled,
    toast,
    writeConfigToRepo,
    writeTargets,
  ]);

  const openImportConfigModal = useCallback(() => {
    if (!canImportConfig || importDisabled) return;
    void openProjectConfigImportModal({
      migrations: configMigrations,
      migrateProjectConfig,
    }).then((outcome) => {
      if (!outcome.success) return;
      const { page, migration } = outcome.data;
      const nextForm = projectSettingsDomainsToForm(
        mergeProjectSettingsPage(page, domains),
        remotes
      );
      setFormSnapshot({
        baseline: nextForm,
        form: nextForm,
        savedForm: nextForm,
        touchedFields: new Set(),
      });
      toast(`${migration.label} config imported`, {
        description: `${migration.files.join(', ')} was imported successfully.`,
      });
      onSuccess();
    });
  }, [
    canImportConfig,
    configMigrations,
    domains,
    importDisabled,
    migrateProjectConfig,
    onSuccess,
    openProjectConfigImportModal,
    remotes,
    toast,
  ]);

  const handleUndo = useCallback(() => {
    if (inFlight.current || !live.current) return;
    setFormSnapshot({
      ...resolvedSnapshot,
      form: savedForm,
      touchedFields: new Set(),
    });
    setHasFailedSave(false);
    setWorktreeDirectoryError(null);
    setSaveStatus('idle');
  }, [resolvedSnapshot, savedForm]);

  return {
    form,
    dirty,
    saveStatus: saveStatus === 'saved' && dirty ? 'idle' : saveStatus,
    canShareConfig,
    shareDisabled,
    canImportConfig,
    importDisabled,
    configMigrations,
    worktreeDirectoryError,
    updateLifecycle,
    updateFileHandling,
    updateEnvironment,
    updateGitIdentity,
    updateIntegrationAccounts,
    updatePlacement,
    updateJiraSync,
    getOverrideSources,
    handleSave,
    openShareConfigModal,
    openImportConfigModal,
    handleUndo,
  };
}

function mergeProjectSettingsPage(
  page: ProjectSettingsPage,
  previous: ProjectSettingsDomains
): ProjectSettingsDomains {
  const host = page.host.kind === 'observed' ? page.host.value.domains : previous;
  return {
    lifecycle: host.lifecycle,
    fileHandling: host.fileHandling,
    environment: host.environment,
    gitIdentity: page.durable.gitIdentity,
    integrationAccounts: page.durable.integrationAccounts,
    jiraSync: page.durable.jiraSync,
    placement: {
      ...host.placement,
      ...page.durable.placement,
    },
  };
}
