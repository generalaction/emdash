import type { CommandContext } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it } from 'vitest';
import { provider } from './index';

const CONVERSATION_ID = '4f0c2f6e-7c1b-4c57-9c0e-0d1b8a6c2f11';

function buildArgs(overrides: Partial<CommandContext> = {}): string[] {
  return provider.behavior.prompt!.buildCommand({
    cli: 'kilo',
    autoApprove: false,
    isResuming: false,
    model: '',
    sessionId: CONVERSATION_ID,
    ...overrides,
  }).args;
}

describe('Kilo terminal command', () => {
  it('starts a new session without naming one', () => {
    expect(buildArgs()).toEqual([]);
    expect(buildArgs({ autoApprove: true, initialPrompt: 'fix the build' })).toEqual([
      '--auto',
      '--prompt',
      'fix the build',
    ]);
    // A native id is only ever passed to reopen that session.
    expect(buildArgs({ providerSessionId: 'ses_native' })).toEqual([]);
  });

  // Checked on Kilo 7.11.3: `-s, --session` is the "session id to continue".
  it('reopens the session whose id the plugin reported', () => {
    expect(buildArgs({ isResuming: true, providerSessionId: 'ses_native' })).toEqual([
      '--session',
      'ses_native',
    ]);
    expect(
      buildArgs({ isResuming: true, autoApprove: true, providerSessionId: 'ses_native' })
    ).toEqual(['--session', 'ses_native', '--auto']);
  });

  // The conversation id stands in until a native id is reported; Kilo would not find it.
  it.each([undefined, CONVERSATION_ID])(
    'continues the latest session of the folder without a native id (%s)',
    (providerSessionId) => {
      expect(buildArgs({ isResuming: true, providerSessionId })).toEqual(['--continue']);
    }
  );

  it('takes only ids Kilo mints from its plugin', () => {
    const validate = provider.behavior.sessions!.validateSessionId!;
    expect(validate('ses_native')).toBe(true);
    expect(validate(CONVERSATION_ID)).toBe(false);
  });
});
