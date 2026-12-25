import z from 'zod';
import { parseJsonObject } from '../project-settings-json';
import {
  addScript,
  createProjectConfigMigrator,
  readSourceFile,
  trimmedText,
} from './config-migration-utils';

const CONDUCTOR_CONFIG_FILE = 'conductor.json';
const CONDUCTOR_WORKTREE_INCLUDE_FILE = '.worktreeinclude';

const conductorConfigSchema = z
  .object({
    scripts: z
      .object({
        setup: z.string().optional(),
        run: z.string().optional(),
        archive: z.string().optional(),
      })
      .optional(),
    runScriptMode: z.enum(['concurrent', 'nonconcurrent']).optional(),
    enterpriseDataPrivacy: z.boolean().optional(),
  })
  .passthrough();

function parseWorktreeInclude(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

export const conductorConfigMigrator = createProjectConfigMigrator(
  'conductor',
  'Conductor',
  async (project, data) => {
    const config = await readSourceFile(project, CONDUCTOR_CONFIG_FILE, 'Conductor config');
    if (config !== null) {
      const conductorConfig = conductorConfigSchema.parse(parseJsonObject(config));
      data.files.push(CONDUCTOR_CONFIG_FILE);

      addScript(data, 'scripts.setup', trimmedText(conductorConfig.scripts?.setup));
      addScript(data, 'scripts.run', trimmedText(conductorConfig.scripts?.run));
      addScript(data, 'scripts.teardown', trimmedText(conductorConfig.scripts?.archive));
    }

    const worktreeInclude = await readSourceFile(
      project,
      CONDUCTOR_WORKTREE_INCLUDE_FILE,
      'Conductor worktree include'
    );
    if (worktreeInclude === null) return;
    const patterns = parseWorktreeInclude(worktreeInclude);
    if (patterns.length > 0) {
      data.files.push(CONDUCTOR_WORKTREE_INCLUDE_FILE);
      data.settings.preservePatterns = patterns;
      data.fields.push('preservePatterns');
    }
  }
);
