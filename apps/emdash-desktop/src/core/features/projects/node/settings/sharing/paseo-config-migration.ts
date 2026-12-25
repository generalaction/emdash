import z from 'zod';
import { parseJsonObject } from '../project-settings-json';
import {
  addScript,
  createProjectConfigMigrator,
  normalizedCommandLines,
  readSourceFile,
} from './config-migration-utils';

const PASEO_CONFIG_FILE = 'paseo.json';

const paseoCommandSchema = z.union([z.string(), z.array(z.string())]);

const paseoScriptSchema = z
  .object({
    command: z.string().optional(),
    type: z.string().optional(),
    port: z.number().optional(),
  })
  .passthrough();

const paseoConfigSchema = z
  .object({
    worktree: z
      .object({
        setup: paseoCommandSchema.optional(),
        teardown: paseoCommandSchema.optional(),
        terminals: z.array(z.unknown()).optional(),
      })
      .passthrough()
      .optional(),
    scripts: z.record(z.string(), paseoScriptSchema).optional(),
  })
  .passthrough();

function normalizeCommand(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;

  const commands = Array.isArray(value) ? value : [value];
  return normalizedCommandLines(commands);
}

export const paseoConfigMigrator = createProjectConfigMigrator(
  'paseo',
  'Paseo',
  async (project, data) => {
    const content = await readSourceFile(project, PASEO_CONFIG_FILE, 'Paseo config');
    if (content === null) return;
    const paseoConfig = paseoConfigSchema.parse(parseJsonObject(content));
    data.files.push(PASEO_CONFIG_FILE);

    addScript(data, 'scripts.setup', normalizeCommand(paseoConfig.worktree?.setup));
    addScript(data, 'scripts.teardown', normalizeCommand(paseoConfig.worktree?.teardown));
  }
);
