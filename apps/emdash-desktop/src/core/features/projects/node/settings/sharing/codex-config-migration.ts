import * as toml from 'smol-toml';
import z from 'zod';
import {
  addScript,
  createProjectConfigMigrator,
  readSourceFile,
  trimmedText,
} from './config-migration-utils';

const CODEX_ENVIRONMENT_FILE = '.codex/environments/environment.toml';

const codexScriptSectionSchema = z
  .object({
    script: z.string().optional(),
  })
  .passthrough();

const codexActionSchema = z
  .object({
    name: z.string().optional(),
    icon: z.string().optional(),
    command: z.string().optional(),
  })
  .passthrough();

const codexEnvironmentSchema = z
  .object({
    setup: codexScriptSectionSchema.optional(),
    cleanup: codexScriptSectionSchema.optional(),
    actions: z.array(codexActionSchema).optional(),
  })
  .passthrough();

export const codexConfigMigrator = createProjectConfigMigrator(
  'codex',
  'Codex',
  async (project, data) => {
    const content = await readSourceFile(project, CODEX_ENVIRONMENT_FILE, 'Codex environment file');
    if (content === null) return;
    const codexEnvironment = codexEnvironmentSchema.parse(toml.parse(content));
    data.files.push(CODEX_ENVIRONMENT_FILE);

    addScript(data, 'scripts.setup', trimmedText(codexEnvironment.setup?.script));
    addScript(data, 'scripts.teardown', trimmedText(codexEnvironment.cleanup?.script));
  }
);
