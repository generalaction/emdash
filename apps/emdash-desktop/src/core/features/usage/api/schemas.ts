import {
  providerUsageSchema,
  usageAccountSchema,
  usageWindowSchema,
} from '@emdash/core/primitives/provider-usage/api';
import { z } from 'zod';

export const usageMachineSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['connected', 'disconnected', 'checking', 'error']),
  providers: z.array(providerUsageSchema),
});

export const usageAccountViewSchema = z.object({
  key: z.string(),
  providerId: z.string(),
  account: usageAccountSchema,
  windows: z.array(usageWindowSchema.extend({ stale: z.boolean() })),
  message: z.string().optional(),
});

export const usageOverviewSchema = z.object({
  accounts: z.array(usageAccountViewSchema),
  machines: z.array(usageMachineSchema),
  error: z.string().optional(),
});

export type UsageMachine = z.infer<typeof usageMachineSchema>;
export type UsageAccountView = z.infer<typeof usageAccountViewSchema>;
export type UsageOverview = z.infer<typeof usageOverviewSchema>;
