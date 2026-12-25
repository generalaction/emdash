import {
  defineContract,
  liveModel,
  liveState,
  liveLog,
  mutation,
  procedure,
} from '@emdash/wire/rpc';
import { z } from 'zod';

export const sessionKeySchema = z.object({ sessionId: z.string() });
export const noteSchema = z.object({ id: z.string(), text: z.string() });
export const notesStateSchema = z.object({ notes: z.array(noteSchema) });


export const notesApi = defineContract({
  activity: liveLog({ key: sessionKeySchema }),
  session: liveModel({
    key: sessionKeySchema,
    states: {
      notes: liveState({ data: notesStateSchema }),
    },
    mutations: {
      addNote: mutation({
        input: z.object({ text: z.string() }),
        data: noteSchema,
        error: z.string(),
      }),
    },
  }),
  clearNotes: procedure({
    input: sessionKeySchema,
    output: notesStateSchema,
  }),
});
