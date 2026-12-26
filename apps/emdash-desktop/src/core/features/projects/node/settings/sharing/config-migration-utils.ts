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
import { fileKey, fsErrorMessage } from '@core/services/runtime-broker/node/files';
import type { ProjectConfigMigrationWriter, ProjectConfigMigrator } from './config-migration';
import { CONFIG_FILE, writeWorkspaceConfigFile } from './workspace-config-file';

type ScriptField = Extract<ShareableProjectSettingsWriteField, `scripts.${string}`>;

type MigrationSettingsData = {
  settings: ShareableProjectSettings;
  files: string[];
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

async function applyProjectConfigMigration(
  project: ProjectProvider,
  request: MigrateProjectConfigRequest,
  migration: ProjectConfigMigration,
  writer: ProjectConfigMigrationWriter
): Promise<Result<ProjectConfigMigration, UpdateProjectSettingsError>> {
  // The source files can change after they were shown. Both destinations end up running these
  // commands, so nothing is written unless they are still the reviewed ones.
  if (!sameExecutableConfig(emdashExecutableConfig(migration.settings), request.reviewedCommands)) {
    return writeConfigFailed(
      `The ${migration.label} commands changed after they were shown. Close this and review them again.`
    );
  }

  if (request.destination === 'local') {
    const updateResult = await writer.patchPersonalConfig({
      ...(migration.settings.preservePatterns !== undefined
        ? { preservePatterns: [...migration.settings.preservePatterns] }
        : {}),
      ...(migration.settings.scripts ? { scripts: { ...migration.settings.scripts } } : {}),
    });
    if (!updateResult.success) return updateResult;
    return ok(migration);
  }

  // An existing file was refused before the import started; creating it fails if one appeared since.
  const written = await writeWorkspaceConfigFile(
    project.files,
    project.resolveProjectPath(CONFIG_FILE),
    `${JSON.stringify(migration.settings, null, 2)}\n`,
    undefined
  );
  if (!written.success) {
    return writeConfigFailed(`Could not write ${CONFIG_FILE}: ${fsErrorMessage(written.error)}`);
  }

  const clearResult = await writer.clearPersonalFields(migration.fields);
  if (!clearResult.success) {
    log.warn('Failed to clear imported local project settings', clearResult.error);
    return writeConfigFailed(`Wrote ${CONFIG_FILE}, but failed to clear local project settings.`);
  }

  return ok(migration);
}

/**
 * Reads a provider's config file. Returns null when it is missing, and when it cannot be read or
 * was truncated, which is logged under `description`.
 */
export async function readSourceFile(
  project: ProjectProvider,
  relPath: string,
  description: string
): Promise<string | null> {
  const { files } = project;
  const filePath = project.resolveProjectPath(relPath);
  const exists = await files.client.fs.exists(fileKey(files, filePath));
  if (!exists.success) {
    log.warn(`Failed to inspect ${description} for migration`, exists.error);
    return null;
  }
  if (!exists.data.exists) return null;

  const content = await files.client.fs.readText(fileKey(files, filePath));
  if (!content.success) {
    log.warn(`Failed to read ${description} for migration`, content.error);
    return null;
  }
  if (content.data.truncated) {
    log.warn(`${description} was truncated during migration`, {
      path: filePath,
      totalSize: content.data.totalSize,
    });
    return null;
  }
  return content.data.content;
}

/** `read` adds what it finds to `data`; nothing is importable while `data.fields` is empty. */
export function createProjectConfigMigrator(
  provider: ProjectConfigMigration['provider'],
  label: string,
  read: (project: ProjectProvider, data: MigrationSettingsData) => Promise<void>
): ProjectConfigMigrator {
  const inspect = async (project: ProjectProvider): Promise<ProjectConfigMigration | null> => {
    const data: MigrationSettingsData = { settings: {}, files: [], fields: [] };
    await read(project, data);
    return data.fields.length === 0 ? null : { provider, label, ...data };
  };

  return {
    provider,
    inspect,
    migrate: async (project, request, writer) => {
      const migration = await inspect(project);
      if (!migration) return writeConfigFailed(`No supported ${label} settings were found.`);
      return applyProjectConfigMigration(project, request, migration, writer);
    },
  };
}
