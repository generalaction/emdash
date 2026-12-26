import { definePluginCapability } from '@emdash/shared/plugins';
import z from 'zod';

/** Keyed by effort id. */
export const effortCapability = definePluginCapability()(
  'effort',
  z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('selectable'),
      effortOptions: z.record(
        z.string(),
        z.object({
          label: z.string(),
          level: z.number(),
        })
      ),
    }),
    z.object({
      kind: z.literal('none'),
    }),
  ]),
  { kind: 'none' }
);
