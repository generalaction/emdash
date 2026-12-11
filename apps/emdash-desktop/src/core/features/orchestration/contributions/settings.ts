import { defineSettingsContribution } from '@core/primitives/settings/api';
import {
  DEFAULT_EMDASH_MCP_SETTINGS,
  emdashMcpSettingsSchema,
  type EmdashMcpSettings,
} from '../api/settings';

export const emdashMcpSettingsContribution = defineSettingsContribution<
  'emdashMcp',
  EmdashMcpSettings
>({
  key: 'emdashMcp',
  schema: emdashMcpSettingsSchema,
  defaults: DEFAULT_EMDASH_MCP_SETTINGS,
});
