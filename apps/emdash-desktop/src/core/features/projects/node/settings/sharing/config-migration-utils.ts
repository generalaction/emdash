import {
  emdashExecutableConfig,
  sameExecutableConfig,
} from '@emdash/core/primitives/emdash-config/api';
import { err, ok, type Result } from '@emdash/shared';
import { log } from '@emdash/shared/logger';
import type { ProjectProvider } from '@core/features/projects/api/node/project-provider';
import type {
  MigrateProjectConfigRequest,
  ProjectConfigMigration,
  ShareableProjectSettings,
  ShareableProjectSettingsWriteField,
} from '@core/primitives/project-settings/api';
import type { UpdateProjectSettingsError } from '@core/primitives/projects/api';
import { fsErrorMessage } from '@core/services/runtime-broker/node/files';
import type { ProjectConfigMigrationWriter } from './config-migration';
import { CONFIG_FILE, writeWorkspaceConfigFile } from './workspace-config-file';

type ScriptField = Extract<ShareableProjectSettingsWriteField, `scripts.${string}`>;

export type MigrationSettingsData = {
  settings: ShareableProjectSettings;
  fields: ShareableProjectSettingsWriteField[];
};

export function writeConfigFailed<T = never>(
  message: string
): Result<T, UpdateProjectSettingsError> {
  return err({ type: 'write-config-failed', message });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function projectPath(project: ProjectProvider, relPath: string): string {
  return project.resolveProjectPath(relPath);
}

export function trimmedText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizedCommandLines(commands: string[]): string | undefined {
  const normalized = commands.map((command) => command.trim()).filter(Boolean);
  return normalized.length > 0 ? normalized.join('\n') : undefined;
}

export function setScript(
  settings: ShareableProjectSettings,
  field: ScriptField,
  value: string
): void {
  settings.scripts ??= {};
  if (field === 'scripts.prepare') settings.scripts.prepare = value;
  if (field === 'scripts.setup') settings.scripts.setup = value;
  if (field === 'scripts.run') settings.scripts.run = value;
  if (field === 'scripts.teardown') settings.scripts.teardown = value;
}

export function addScript(
  data: MigrationSettingsData,
  field: ScriptField,
  value: string | undefined
): void {
  if (!value) return;
  setScript(data.settings, field, value);
  data.fields.push(field);
}

export async function applyProjectConfigMigration(
  project: ProjectProvider,
  request: MigrateProjectConfigRequest,
  data: MigrationSettingsData,
  migration: ProjectConfigMigration,
  writer: ProjectConfigMigrationWriter
): Promise<Result<ProjectConfigMigration, UpdateProjectSettingsError>> {
  // The source files can change after they were shown. Both destinations end up running these
  // commands, so nothing is written unless they are still the reviewed ones.
  if (!sameExecutableConfig(emdashExecutableConfig(data.settings), request.reviewedCommands)) {
    return writeConfigFailed(
      `The ${migration.label} commands changed after they were shown. Close this and review them again.`
    );
  }

  if (request.destination === 'local') {
    const updateResult = await writer.patchPersonalConfig({
      ...(data.settings.preservePatterns !== undefined
        ? { preservePatterns: [...data.settings.preservePatterns] }
        : {}),
      ...(data.settings.scripts ? { scripts: { ...data.settings.scripts } } : {}),
    });
    if (!updateResult.success) return updateResult;
    return ok(migration);
  }

  // An existing file was refused before the import started; creating it fails if one appeared since.
  const written = await writeWorkspaceConfigFile(
    project.files,
    projectPath(project, CONFIG_FILE),
    `${JSON.stringify(data.settings, null, 2)}\n`,
    undefined
  );
  if (!written.success) {
    return writeConfigFailed(`Could not write ${CONFIG_FILE}: ${fsErrorMessage(written.error)}`);
  }

  const clearResult = await writer.clearPersonalFields(data.fields);
  if (!clearResult.success) {
    log.warn('Failed to clear imported local project settings', clearResult.error);
    return writeConfigFailed(`Wrote ${CONFIG_FILE}, but failed to clear local project settings.`);
  }

  return ok(migration);
}
