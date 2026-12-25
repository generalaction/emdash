import { describe, expect, it } from 'vitest';
import { provider } from './index';

const baseContext = {
  cli: 'junie',
  autoApprove: false,
  initialPrompt: undefined,
  sessionId: 'emdash-session-id',
  providerSessionId: undefined,
  isResuming: false,
  model: '',
};

describe('junie provider', () => {
  it('resume passes the session id', () => {
    const command = provider.behavior.prompt!.buildCommand({
      ...baseContext,
      providerSessionId: 'junie-session-id',
      isResuming: true,
    });

    expect(command).toEqual({
      command: 'junie',
      args: ['--session-id', 'junie-session-id'],
      env: {},
    });
  });
});
