import { definePluginCapability } from '@emdash/shared/plugins';
import z from 'zod';

export const autoApproveCapability = definePluginCapability()(
  'auto-approve',
  z.object({
    kind: z.enum(['supported', 'none']),
  }),
  { kind: 'none' }
);
