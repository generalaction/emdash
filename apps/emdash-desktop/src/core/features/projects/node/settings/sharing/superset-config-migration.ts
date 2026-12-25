import z from 'zod';
import type { ShareableProjectSettingsWriteField } from '@core/primitives/project-settings/api';
import { parseJsonObject } from '../project-settings-json';
import {
  createProjectConfigMigrator,
  normalizedCommandLines,
  readSourceFile,
  setScript,
} from './config-migration-utils';

const SUPERSET_CONFIG_FILE = '.superset/config.json';

const supersetScriptOverrideSchema = z
  .object({
    before: z.array(z.string()).optional(),
    after: z.array(z.string()).optional(),
  })
  .passthrough();

const supersetScriptSchema = z.union([z.array(z.string()), supersetScriptOverrideSchema]);

const supersetConfigSchema = z
  .object({
    setup: supersetScriptSchema.optional(),
    teardown: supersetScriptSchema.optional(),
    run: supersetScriptSchema.optional(),
  })
  .passthrough();

const SUPERSET_SCRIPT_FIELDS = [
  { source: 'setup', target: 'scripts.setup' },
  { source: 'run', target: 'scripts.run' },
  { source: 'teardown', target: 'scripts.teardown' },
] as const satisfies Array<{
  source: 'setup' | 'run' | 'teardown';
  target: ShareableProjectSettingsWriteField;
}>;

export const supersetConfigMigrator = createProjectConfigMigrator(
  'superset',
  'Superset',
  async (project, data) => {
    const content = await readSourceFile(project, SUPERSET_CONFIG_FILE, 'Superset config');
    if (content === null) return;
    const config = supersetConfigSchema.parse(parseJsonObject(content));
    data.files.push(SUPERSET_CONFIG_FILE);

    for (const { source, target } of SUPERSET_SCRIPT_FIELDS) {
      const script = config[source];
      if (!Array.isArray(script)) continue;

      const value = normalizedCommandLines(script);
      if (!value) continue;
      setScript(data.settings, target, value);
      data.fields.push(target);
    }
  }
);
