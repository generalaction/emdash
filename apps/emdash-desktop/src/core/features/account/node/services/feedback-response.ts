import { z } from 'zod';
import type { AccountFeedbackFailedError } from '../account-errors';

const UNAVAILABLE_MESSAGE =
  'Feedback could not be delivered right now. Try again later, or open a GitHub issue.';

/** Used when the server rejects feedback without a message of its own. */
const REJECTED_MESSAGES: Partial<Record<number, string>> = {
  400: 'This feedback could not be accepted. Check the message and attachments, then try again.',
  403: 'This account cannot send in-app feedback. You can open a GitHub issue instead.',
  413: 'This feedback is too large. Remove some attachments and try again.',
  415: 'An attachment has an unsupported file type. Use PNG, JPEG, WebP or GIF images.',
  429: 'Too many requests. Wait a while, then try sending your feedback again.',
};

const errorPayloadSchema = z.object({
  error: z.string().max(100).optional().catch(undefined),
  message: z.string().trim().min(1).max(500).optional().catch(undefined),
});

/**
 * Describes a response other than `200 {"ok": true}`, or returns null for that one. The server's
 * message is shown only for rejections the user can act on; `payload` is null for non-JSON bodies,
 * such as the plain-text 429 of the server's general rate limiter.
 */
export function feedbackResponseError(
  status: number,
  payload: unknown
): AccountFeedbackFailedError | null {
  if (status === 200 && z.object({ ok: z.literal(true) }).safeParse(payload).success) return null;

  const parsed = errorPayloadSchema.safeParse(payload);
  const { error: reason, message } = parsed.success ? parsed.data : {};
  const rejectedMessage = REJECTED_MESSAGES[status];
  return {
    type: 'feedback_failed',
    status,
    reason,
    message: rejectedMessage ? (message ?? rejectedMessage) : UNAVAILABLE_MESSAGE,
  };
}

/**
 * Describes a request that got no response. Only the error's name is kept: fetch error messages
 * can quote request headers, which hold the session token.
 */
export function feedbackRequestError(error: unknown): AccountFeedbackFailedError {
  const reason = error instanceof Error ? error.name : 'unknown';
  return {
    type: 'feedback_failed',
    reason,
    message:
      reason === 'TimeoutError'
        ? 'Sending feedback timed out. Check your connection and try again.'
        : 'Could not reach the Emdash server. Check your connection and try again.',
  };
}
