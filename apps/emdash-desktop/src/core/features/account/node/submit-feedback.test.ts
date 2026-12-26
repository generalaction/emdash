import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import { submitFeedback } from './submit-feedback';

const feedback = {
  content: 'private feedback text',
  files: [{ filename: 'a.png', mimeType: 'image/png', bytes: new Uint8Array([1]) }],
};

describe('submitFeedback', () => {
  it('sends the feedback through the account service', async () => {
    const service = { submitFeedback: vi.fn(async () => ok<void>()) };
    const logger = { error: vi.fn() };

    expect(await submitFeedback(service, logger, feedback)).toEqual({ success: true });

    expect(service.submitFeedback).toHaveBeenCalledExactlyOnceWith(feedback);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each(['not_signed_in', 'session_expired'] as const)(
    'asks the user to sign in after %s',
    async (type) => {
      const service = { submitFeedback: async () => err({ type, message: 'Sign in again.' }) };

      expect(await submitFeedback(service, { error: vi.fn() }, feedback)).toEqual({
        success: false,
        signInRequired: true,
        error: 'Sign in again.',
      });
    }
  );

  it('returns the message to show and logs only the type, status and reason', async () => {
    const error = {
      type: 'feedback_failed' as const,
      status: 403,
      reason: 'feedback_banned',
      message: 'This account cannot send feedback.',
    };
    const logger = { error: vi.fn() };

    expect(
      await submitFeedback({ submitFeedback: async () => err(error) }, logger, feedback)
    ).toEqual({ success: false, signInRequired: false, error: error.message });

    expect(logger.error.mock.calls).toEqual([
      [
        'Feedback submission failed',
        { type: 'feedback_failed', status: 403, reason: 'feedback_banned' },
      ],
    ]);
  });

  it('does not show why the stored session could not be read', async () => {
    const error = { type: 'session_persistence_failed' as const, message: 'SQLITE_BUSY' };

    const result = await submitFeedback(
      { submitFeedback: async () => err(error) },
      { error: vi.fn() },
      feedback
    );

    expect(result).toMatchObject({ success: false, signInRequired: false });
    expect(JSON.stringify(result)).not.toContain('SQLITE_BUSY');
  });
});
