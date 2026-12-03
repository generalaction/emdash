import { defineVersionedSchema } from '@emdash/core/primitives/versioned-schema/api';
import { imageAttachmentMimeTypeSchema } from '@emdash/core/runtimes/acp/api/client';
import { z } from 'zod';
import { days, defineMemento } from '@core/primitives/mementos/api';
import { conversationSubject } from './subject';

export const ACP_DRAFT_MAX_LENGTH = 65_536;

const acpDraftV1Schema = z.object({
  version: z.literal('1'),
  text: z.string().max(ACP_DRAFT_MAX_LENGTH),
  attachments: z.array(
    z.object({
      id: z.string(),
      mimeType: imageAttachmentMimeTypeSchema,
      name: z.string().optional(),
    })
  ),
});

const acpDraftV2Schema = acpDraftV1Schema.extend({
  version: z.literal('2'),
  /** Ids of returned queued prompts (never sent) whose text this draft already holds. */
  returnedPromptIds: z.array(z.string()),
});

export const acpDraftSchema = defineVersionedSchema()
  .initial('1', acpDraftV1Schema)
  .version('2', acpDraftV2Schema, (v1) => ({ ...v1, version: '2' as const, returnedPromptIds: [] }))
  .build();
export type AcpDraftState = typeof acpDraftSchema.Type;

export const acpDraftMemento = defineMemento({
  id: 'conversations.acp-draft',
  subject: conversationSubject,
  schema: acpDraftSchema,
  default: {
    version: '2' as const,
    text: '',
    attachments: [],
    returnedPromptIds: [],
  },
  retention: { tier: 'persisted', maxAge: days(90), maxEntries: 5_000 },
});
