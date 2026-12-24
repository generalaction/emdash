import type { FsError } from '@emdash/core/runtimes/files/api';
import type { PersonalProjectConfig } from '@emdash/core/runtimes/workspace-registry/api';
import { ok, type Result } from '@emdash/shared';
import type { ShareableProjectSettingsWriteField } from '@core/primitives/project-settings/api';
import { SHAREABLE_FIELD_ACCESSORS } from '@core/primitives/project-settings/api';
import {
  fileKey,
  singleFileChunk,
  type FilesClientScope,
} from '@core/services/runtime-broker/node/files';
import { parseJsonObject } from '../project-settings-json';

export const CONFIG_FILE = '.emdash.json';

export function parseWorkspaceConfigObject(raw: string): Record<string, unknown> {
  return parseJsonObject(raw) as Record<string, unknown>;
}

/**
 * Never replaces an edit the caller has not seen: with the ETag of the content it read, only that
 * version is replaced; without one, the file is created and a file that appeared since is kept.
 */
export async function writeWorkspaceConfigFile(
  files: FilesClientScope,
  configPath: string,
  content: string,
  existingEtag: string | undefined
): Promise<Result<void, FsError>> {
  const key = fileKey(files, configPath);
  if (existingEtag !== undefined) {
    return files.client.fs.writeFile({
      ...key,
      content,
      precondition: { kind: 'etag', etag: existingEtag },
    });
  }
  const bytes = Buffer.from(content);
  const uploaded = await files.client.fs.upload(
    { ...key, overwrite: false },
    {
      name: CONFIG_FILE,
      mimeType: 'application/json',
      size: bytes.byteLength,
      source: singleFileChunk(bytes),
    }
  );
  return uploaded.success ? ok() : uploaded;
}

function setNested(obj: Record<string, unknown>, path: string[], value: unknown): void {
  let cursor = obj;
  for (const segment of path.slice(0, -1)) {
    const child = cursor[segment];
    if (!child || typeof child !== 'object' || Array.isArray(child)) {
      cursor[segment] = {};
    }
    cursor = cursor[segment] as Record<string, unknown>;
  }
  cursor[path[path.length - 1]] = value;
}

export function patchShareableProjectSettingsFields(
  config: Record<string, unknown>,
  settings: PersonalProjectConfig,
  fields: ShareableProjectSettingsWriteField[]
): ShareableProjectSettingsWriteField[] {
  const writtenFields: ShareableProjectSettingsWriteField[] = [];
  for (const field of fields) {
    const accessor = SHAREABLE_FIELD_ACCESSORS[field];
    const value = accessor.get(settings);
    if (value === undefined) continue;
    setNested(config, accessor.path, value);
    writtenFields.push(field);
  }
  return writtenFields;
}
