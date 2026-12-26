import type { Logger } from '@emdash/shared/logger';
import type { SubmitFeedbackResult } from '@core/primitives/desktop-host/api/host-contract';
import type { FeedbackSubmission } from './account-types';
import type { EmdashAccountService } from './services/emdash-account-service';

/** Sends in-app feedback for the renderer, which gets only a message to show, never the token. */
export async function submitFeedback(
  accountService: Pick<EmdashAccountService, 'submitFeedback'>,
  logger: Pick<Logger, 'error'>,
  feedback: FeedbackSubmission
): Promise<SubmitFeedbackResult> {
  const result = await accountService.submitFeedback(feedback);
  if (result.success) return { success: true };

  const { error } = result;
  // Never log the feedback itself or the session token.
  logger.error('Feedback submission failed', {
    type: error.type,
    ...(error.type === 'feedback_failed' ? { status: error.status, reason: error.reason } : {}),
  });
  switch (error.type) {
    case 'not_signed_in':
    case 'session_expired':
      return { success: false, signInRequired: true, error: error.message };
    case 'session_persistence_failed':
      return {
        success: false,
        signInRequired: false,
        error: 'Could not access your Emdash session. Try again, or sign in again in Settings.',
      };
    case 'feedback_failed':
      return { success: false, signInRequired: false, error: error.message };
  }
}
