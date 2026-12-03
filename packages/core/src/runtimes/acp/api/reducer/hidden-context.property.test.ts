/**
 * Property: hidden prompt context never shows up in a replayed transcript, and the visible
 * prompt text always does, unchanged.
 *
 * For every visible text t and hidden context h (arbitrary strings, biased towards the
 * `<emdash-hidden-context>` markers), the prompt blocks SessionCell sends to the provider,
 * replayed one by one as `user_message_chunk`s and folded by the transcript parser, give
 * exactly one user message whose text is t, while the agent still receives h in a block of its
 * own.
 *
 * Precondition: t is not itself one complete marker block (`<emdash-hidden-context>\n…\n
 * </emdash-hidden-context>`); that exact form is reserved for hidden context.
 *
 * Guards:
 * - 01439a90f2 (#3278) hidden context was sent as plain text and replayed as the user's message
 * - 627cd05bc0 (#3278) pattern stripping erased visible text containing the markers and leaked
 *   the rest of a context that contained the closing marker
 */
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { noopLogger } from '@emdash/shared/logger';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { FakeAcpAgent } from '#runtimes/acp/node/acp-test-support';
import { SessionCell } from '#runtimes/acp/node/session/cell';
import { decodeSessionUpdate } from './decode';
import { AcpTranscriptParser } from './parser';

const OPEN = '<emdash-hidden-context>';
const CLOSE = '</emdash-hidden-context>';

/** Strings made of ordinary text and marker fragments, so markers appear often. */
const markerText = fc
  .array(
    fc.oneof(
      { weight: 3, arbitrary: fc.string({ maxLength: 6 }) },
      { weight: 1, arbitrary: fc.constantFrom(OPEN, CLOSE, `${OPEN}\n`, `\n${CLOSE}`, '\n') }
    ),
    { maxLength: 6 }
  )
  .map((parts) => parts.join(''));

function isWholeMarkerBlock(text: string): boolean {
  return text.startsWith(`${OPEN}\n`) && text.endsWith(`\n${CLOSE}`);
}

async function sentBlocks(text: string, hiddenContext: string): Promise<string[]> {
  const agent = new FakeAcpAgent();
  agent.prompt = vi.fn().mockResolvedValue({ stopReason: 'end_turn' });
  const cell = new SessionCell({
    conversationId: 'conv',
    providerId: 'claude',
    acpSessionId: 'session',
    agent,
    resolveAttachment: vi.fn(),
    logger: noopLogger,
  });
  try {
    cell.applySessionReady();
    await cell.prompt({ text, ...(hiddenContext ? { hiddenContext } : {}) });
  } finally {
    cell.dispose();
  }
  const [request] = vi.mocked(agent.prompt).mock.calls[0];
  return request.prompt.flatMap((block: { type: string; text?: string }) =>
    block.type === 'text' && block.text !== undefined ? [block.text] : []
  );
}

function replayedUserText(blocks: readonly string[]): string[] {
  const parser = new AcpTranscriptParser({ conversationId: 'conv' });
  parser.beginReplay(0);
  for (const text of blocks) {
    const event = decodeSessionUpdate({
      sessionUpdate: 'user_message_chunk',
      messageId: 'replayed-prompt',
      content: { type: 'text', text },
    } as SessionUpdate);
    parser.pushEvent(event, 1);
  }
  parser.endReplay(2);
  return parser.history.flatMap((turn) =>
    turn.items.flatMap((item) =>
      item.kind === 'message' && item.role === 'user' ? [item.text] : []
    )
  );
}

describe('hidden prompt context through a provider replay', () => {
  it('replays exactly the visible text, for any text and context', async () => {
    await fc.assert(
      fc.asyncProperty(
        markerText.filter((t) => t.trim().length > 0 && !isWholeMarkerBlock(t)),
        markerText,
        async (text, hiddenContext) => {
          const blocks = await sentBlocks(text, hiddenContext);
          // The agent receives the visible text as its own block and the hidden context in
          // another one: dropping either is not a way to keep it out of the transcript.
          expect(blocks).toContain(text);
          if (hiddenContext) {
            expect(blocks.some((block) => block !== text && block.includes(hiddenContext))).toBe(
              true
            );
          }
          expect(replayedUserText(blocks)).toEqual([text]);
        }
      )
    );
  });
});
