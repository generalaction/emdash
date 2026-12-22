import { ok } from '@emdash/shared';
import { z } from 'zod';

// v1.2.17 packages/core/src/runtimes/acp/api/schemas.ts and node/api/procedures.ts.
export const legacyCancelInput = z.object({ conversationId: z.string() });
type Prompt = { text: string };
type ReadyRecord = {
  cell: { editQueuedPrompt(id: string, input: Prompt): ReturnType<typeof ok<void>> };
};
export function legacyQueueHandlers(runtime: {
  cancelTurn(id: string): Promise<ReturnType<typeof ok<void>>>;
  readyRecord(id: string): ReadyRecord | undefined;
}) {
  return {
    cancelTurn(input: { conversationId: string }) {
      return runtime.cancelTurn(input.conversationId);
    },
    // v1.2.17 node/runtime/session-manager.ts:424–425, after resolving a known conversation.
    editQueuedPrompt({
      conversationId,
      id,
      input,
    }: {
      conversationId: string;
      id: string;
      input: Prompt;
    }) {
      const record = runtime.readyRecord(conversationId);
      return record ? record.cell.editQueuedPrompt(id, input) : ok<void>();
    },
  };
}
