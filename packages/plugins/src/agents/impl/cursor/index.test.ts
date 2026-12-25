import { describe, expect, it } from 'vitest';
import { provider } from './index';

const baseContext = {
  cli: 'cursor-agent',
  autoApprove: false,
  initialPrompt: undefined,
  sessionId: 'emdash-session-id',
  providerSessionId: undefined,
  isResuming: false,
  model: '',
};

describe('cursor provider', () => {
  it('starts a fresh chat without resume flags', () => {
    expect(provider.behavior.prompt!.buildCommand(baseContext)).toEqual({
      command: 'cursor-agent',
      args: [],
      env: {},
    });
  });

  it('resumes the chat id captured by its hooks', () => {
    const command = provider.behavior.prompt!.buildCommand({
      ...baseContext,
      providerSessionId: 'cursor-chat-id',
      isResuming: true,
      autoApprove: true,
    });

    expect(command).toEqual({
      command: 'cursor-agent',
      args: ['--resume', 'cursor-chat-id', '-f', '--approve-mcps'],
      env: {},
    });
  });

  it('falls back to a bare --resume when no chat id is known', () => {
    const command = provider.behavior.prompt!.buildCommand({ ...baseContext, isResuming: true });

    expect(command).toEqual({ command: 'cursor-agent', args: ['--resume'], env: {} });
  });
});
