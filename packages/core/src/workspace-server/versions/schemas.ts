import { z } from 'zod';

export const clientHelloSchema = z.object({
  protocolVersion: z.string(),
  client: z.object({
    id: z.string(),
    appVersion: z.string(),
  }),
});
