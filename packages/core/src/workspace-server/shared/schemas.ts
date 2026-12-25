import { z } from 'zod';

export const runtimeUnavailableErrorSchema = z.object({
  type: z.literal('runtime-unavailable'),
  message: z.string(),
});
