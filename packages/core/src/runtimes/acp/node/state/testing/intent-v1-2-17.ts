import { z } from 'zod';
import { legacyCatalog } from './config-v1-2-17';

// Frozen from v1.2.17: packages/core/src/runtimes/acp/node/runtime/session-intent-schemas.ts
// and its dependencies in runtimes/acp/api/models/config.ts. Do not import the current reader.
const values = z.record(z.string(), z.union([z.string(), z.boolean()]));
const configured = z.object({ options: values.optional() });
const capabilities = z.object({
  options: legacyCatalog.optional(),
  configuredOptions: values.optional(),
  discoveryContext: z.string().optional(),
  clearedOptions: values.optional(),
  availableCommands: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      source: z.literal('provider-command'),
      inputHint: z.string().optional(),
    })
  ),
});

export const legacyPersistedIntentV1Schema = z.object({
  version: z.literal('1'),
  conversationId: z.string(),
  providerId: z.string(),
  cwd: z.string(),
  sessionId: z.string().nullable(),
  unstarted: z.boolean().optional(),
  initialQueueConsumed: z.boolean().optional(),
  configured,
  presentation: z.object({
    configured,
    lastKnownCapabilities: capabilities,
    lastKnownMcpServers: z.array(
      z.object({
        name: z.string(),
        transport: z.enum(['stdio', 'http', 'sse']).optional(),
        startupError: z.string().optional(),
      })
    ),
    lastKnownUsage: z
      .object({
        contextSize: z.number().int(),
        contextUsed: z.number().int(),
        cost: z.object({ amount: z.number(), currency: z.string() }).nullable(),
      })
      .nullable(),
    observedAt: z.number().int().nullable(),
  }),
});
