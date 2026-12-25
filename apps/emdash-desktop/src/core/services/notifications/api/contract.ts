import { defineContract, eventStream, liveModel, liveState, mutation } from '@emdash/wire/rpc';
import { z } from 'zod';
import { notificationDeliveryEventSchema, notificationListSchema } from './schemas';

const notificationMutationErrorSchema = z.object({
  message: z.string(),
});

const idsInputSchema = z.object({
  ids: z.array(z.string()),
});

const markReadInputSchema = idsInputSchema.extend({
  at: z.number().int(),
});

const markAllReadInputSchema = z.object({
  at: z.number().int(),
});

export const notificationsDomain = 'notifications' as const;

export const notificationsContract = defineContract({
  feed: liveModel({
    key: z.void().optional(),
    states: {
      list: liveState({ data: notificationListSchema }),
    },
    mutations: {
      markRead: mutation({
        input: markReadInputSchema,
        data: z.void(),
        error: notificationMutationErrorSchema,
      }),
      markAllRead: mutation({
        input: markAllReadInputSchema,
        data: z.void(),
        error: notificationMutationErrorSchema,
      }),
      dismiss: mutation({
        input: idsInputSchema,
        data: z.void(),
        error: notificationMutationErrorSchema,
      }),
    },
  }),
  delivery: eventStream({
    key: z.void().optional(),
    event: notificationDeliveryEventSchema,
  }),
});
