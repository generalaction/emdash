import { describe, expect, it } from 'vitest';
import { provider } from './index';

describe('Muse Code provider', () => {
  it('starts the interactive TUI and enables unattended mode when requested', () => {
    const result = provider.behavior.prompt!.buildCommand({
      cli: 'muse',
      autoApprove: true,
      initialPrompt: 'Fix the bug',
      sessionId: 'conversation-1',
      isResuming: false,
      model: '',
    });

    expect(result).toEqual({
      command: 'muse',
      args: ['--yolo'],
      env: {},
    });
  });
});
