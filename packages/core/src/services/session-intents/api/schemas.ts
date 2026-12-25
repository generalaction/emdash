import type { Serializable } from '@emdash/shared';
import { z } from 'zod';

export const serializableValueSchema: z.ZodType<Serializable> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(serializableValueSchema),
    z.record(z.string(), serializableValueSchema),
  ])
);

export type SessionIntentScope = 'acp' | 'tui-agents';
export type SessionIntentStatus = 'active' | 'suspended';

export const sessionIntentSchema = z.object({
  conversationId: z.string().min(1),
  status: z.enum(['active', 'suspended']),
  suspendedCause: z.string().min(1).optional(),
  payload: serializableValueSchema,
  sessionId: z.string().nullable().optional(),
  updatedAt: z.number().int(),
});

export type SessionIntent = z.infer<typeof sessionIntentSchema>;

export type SessionIntentError = {
  type: 'io' | 'decode';
  message: string;
  key?: string;
};
