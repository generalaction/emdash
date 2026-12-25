import { describe, expect, it } from 'vitest';
import { formatAutomationError } from './automation-run-format';

describe('formatAutomationError', () => {
  it.each([
    ['invalid-definition', 'Add a prompt before saving.'],
    ['project-not-found', 'The selected project no longer exists.'],
    ['automation-not-found', 'This automation no longer exists.'],
    ['automation-conflict', 'This automation changed while it was being saved. Try again.'],
    ['deployment-stale', 'This automation changed on its runtime. Try saving again.'],
    ['no-project-attached', 'Attach the automation to a project before opening its runs.'],
    ['run-not-found', 'This automation run no longer exists.'],
    ['run-not-adoptable', 'The automation workspace is not ready yet.'],
    ['adoption-unavailable', 'The automation workspace belongs to a different runtime host.'],
    ['runtime-unavailable', 'Host disconnected'],
    ['workspace-not-found', 'The selected workspace has no path.'],
    [
      'workspace-not-supported',
      'The project repository has no git remotes; worktree automations need one.',
    ],
  ])('shows the main-process message of %s', (type, message) => {
    expect(formatAutomationError(new Error(message, { cause: { type, message } }))).toBe(message);
  });

  it('shows the message of an untyped error', () => {
    expect(formatAutomationError(new Error('wire disconnected'))).toBe('wire disconnected');
  });

  it('falls back to a generic message for a thrown value without one', () => {
    expect(formatAutomationError({ code: 1 })).toBe('Something went wrong');
  });

  it('maps the local cron validation error', () => {
    expect(formatAutomationError(new Error('cron_invalid'))).toBe('Enter a valid schedule');
  });
});
