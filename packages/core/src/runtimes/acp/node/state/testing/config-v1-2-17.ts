import { z } from 'zod';

// Frozen reader from v1.2.17: runtimes/acp/api/models/config.ts.
// In particular: a union of arrays, not an array of unions.
const choice = z.object({ value: z.string(), name: z.string(), description: z.string().nullish() });
const group = z.object({ group: z.string(), name: z.string(), options: z.array(choice) });
const base = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  category: z.string().nullish(),
});
export const legacyCatalog = z.array(
  z.discriminatedUnion('type', [
    base.extend({
      type: z.literal('select'),
      currentValue: z.string(),
      options: z.union([z.array(choice), z.array(group)]),
    }),
    base.extend({ type: z.literal('boolean'), currentValue: z.boolean() }),
  ])
);
