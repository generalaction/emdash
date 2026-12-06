import { describe, expect, it } from 'vitest';
import { buildOmhCommand } from './command';

const context = {
  cli: '/home/user/tools with spaces/omh',
  autoApprove: true,
  initialPrompt: '--help is literal prompt text',
  model: 'provider/model',
  sessionId: 'emdash-uuid-is-not-a-hermes-session',
};

describe('OMH terminal command', () => {
  it('leaves the initial prompt to PTY delivery without inventing CLI flags', () => {
    expect(buildOmhCommand(context)).toEqual({ command: context.cli, args: [], env: {} });
  });

  it('resumes only the provider-native session, not an Emdash UUID', () => {
    expect(
      buildOmhCommand({ ...context, isResuming: true, providerSessionId: 'local-abcd' }).args
    ).toEqual(['--resume', 'local-abcd']);
  });

  it('opens the OMH resume picker when no native session was captured', () => {
    expect(buildOmhCommand({ ...context, isResuming: true }).args).toEqual(['--resume']);
  });

  it('preserves a selected profile as separate argv tokens', () => {
    expect(buildOmhCommand({ ...context, extraArgs: ['-p', 'work'] }).args).toEqual(['-p', 'work']);
  });
});
