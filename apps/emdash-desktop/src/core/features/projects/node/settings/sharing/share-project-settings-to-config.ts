import {
  emdashExecutableConfig,
  parseEmdashConfig,
  type EmdashExecutableConfig,
} from '@emdash/core/primitives/emdash-config/api';
import type { PersonalProjectConfig } from '@emdash/core/runtimes/workspace-registry/api';
import { ok, type Result } from '@emdash/shared';
import { log } from '@emdash/shared/logger';
import type { ShareableProjectSettingsWriteField } from '@core/primitives/project-settings/api';
import type { UpdateProjectSettingsError } from '@core/primitives/projects/api';
import { fileKey, fsErrorMessage } from '@core/services/runtime-broker/node/files';
import { errorMessage, writeConfigFailed } from './config-migration-utils';
import type { ProjectSettingsResolvedTarget } from './project-settings-target-resolver';
import {
  CONFIG_FILE,
  parseWorkspaceConfigObject,
  patchShareableProjectSettingsFields,
  writeWorkspaceConfigFile,
} from './workspace-config-file';

export type SharedProjectConfig = {
  fields: ShareableProjectSettingsWriteField[];
  /** Every command in the written file. */
  commands: EmdashExecutableConfig;
  /** The commands among them that were already in the file and are not part of this share. */
  keptCommands: EmdashExecutableConfig;
};

export async function shareProjectSettingsToConfig(
  target: ProjectSettingsResolvedTarget,
  fields: ShareableProjectSettingsWriteField[],
  personalConfig: PersonalProjectConfig
): Promise<Result<SharedProjectConfig, UpdateProjectSettingsError>> {
  try {
    let config: Record<string, unknown>;
    let existingEtag: string | undefined;
    try {
      const exists = await target.files.client.fs.exists(fileKey(target.files, target.configPath));
      if (!exists.success) {
        const message = `Could not check existing ${CONFIG_FILE}: ${fsErrorMessage(exists.error)}`;
        log.warn('Failed to check project config before writing', exists.error);
        return writeConfigFailed(message);
      }
      if (exists.data.exists) {
        const content = await target.files.client.fs.readText(
          fileKey(target.files, target.configPath)
        );
        if (!content.success) {
          const message = `Could not read existing ${CONFIG_FILE}: ${fsErrorMessage(content.error)}`;
          log.warn('Failed to read project config before writing', content.error);
          return writeConfigFailed(message);
        }
        if (content.data.binary) {
          log.warn('Project config was not a text file before writing', {
            path: target.configPath,
          });
          return writeConfigFailed(`Could not read existing ${CONFIG_FILE}: not a text file.`);
        }
        if (content.data.truncated) {
          const message = `Could not read existing ${CONFIG_FILE}: file was truncated.`;
          log.warn('Project config was truncated before writing', {
            path: target.configPath,
            totalSize: content.data.totalSize,
          });
          return writeConfigFailed(message);
        }
        if (!content.data.etag) {
          log.warn('Project config was read without a version before writing', {
            path: target.configPath,
          });
          return writeConfigFailed(
            `Could not read existing ${CONFIG_FILE}: its version is unknown.`
          );
        }
        existingEtag = content.data.etag;
        config = parseWorkspaceConfigObject(content.data.content);
      } else {
        config = {};
      }
    } catch (error) {
      const message = `Could not read existing ${CONFIG_FILE}: ${errorMessage(error)}`;
      log.warn('Failed to read project config before writing', { error });
      return writeConfigFailed(message);
    }

    const writtenFields = patchShareableProjectSettingsFields(config, personalConfig, fields);

    const content = `${JSON.stringify(config, null, 2)}\n`;
    const written = await writeWorkspaceConfigFile(
      target.files,
      target.configPath,
      content,
      existingEtag
    );
    if (!written.success) {
      log.warn('Failed to write project config to repo', written.error);
      return writeConfigFailed(`Could not write ${CONFIG_FILE}: ${fsErrorMessage(written.error)}`);
    }

    const commands = emdashExecutableConfig(parseEmdashConfig(content).data);
    const keptCommands = { ...commands };
    for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
      if (writtenFields.includes(`scripts.${script}`)) delete keptCommands[script];
    }
    return ok({ fields: writtenFields, commands, keptCommands });
  } catch (error) {
    log.warn('Failed to write project config to repo', { error });
    return writeConfigFailed(errorMessage(error));
  }
}
