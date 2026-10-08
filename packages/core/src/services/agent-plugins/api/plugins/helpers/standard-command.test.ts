import { describe, expect, it } from 'vitest';
import { buildStandardCommand } from './standard-command';

describe('buildStandardCommand', () => {
  it('splits multi-word resume fallback flags into argv parts', () => {
    const result = buildStandardCommand(
      {
        cli: 'codex',
        autoApprove: false,
        sessionId: 'conversation-1',
        isResuming: true,
        model: '',
      },
      {
        resumeFlag: 'resume',
        sessionIdFlag: ' ',
        sessionIdOnResumeOnly: true,
        resumeWithoutSessionFlag: 'resume --last',
      }
    );

    expect(result.args).toEqual(['resume', '--last']);
  });

  it('splits multi-word resume flags before appending the session id', () => {
    const result = buildStandardCommand(
      {
        cli: 'amp',
        autoApprove: false,
        providerSessionId: 'T-thread-1',
        sessionId: 'conversation-1',
        isResuming: true,
        model: '',
      },
      {
        resumeFlag: 'threads continue',
        sessionIdFlag: 'threads continue',
        sessionIdOnResumeOnly: true,
      }
    );

    expect(result.args).toEqual(['threads', 'continue', 'T-thread-1']);
  });

  it('resumes with the captured provider session id when it differs from the emdash id', () => {
    const result = buildStandardCommand(
      {
        cli: 'claude',
        autoApprove: false,
        sessionId: 'conversation-1',
        providerSessionId: 'native-1',
        isResuming: true,
        model: '',
      },
      { resumeFlag: '--resume', sessionIdFlag: '--session-id' }
    );

    expect(result.args).toEqual(['--resume', 'native-1']);
  });

  it('resumes with the emdash session id when no provider session id was captured', () => {
    const result = buildStandardCommand(
      {
        cli: 'claude',
        autoApprove: false,
        sessionId: 'conversation-1',
        isResuming: true,
        model: '',
      },
      { resumeFlag: '--resume', sessionIdFlag: '--session-id' }
    );

    expect(result.args).toEqual(['--resume', 'conversation-1']);
  });

  it('joins =-suffixed resume flags with the captured provider session id', () => {
    const result = buildStandardCommand(
      {
        cli: 'agy',
        autoApprove: false,
        sessionId: 'conversation-1',
        providerSessionId: 'native-1',
        isResuming: true,
        model: '',
      },
      {
        resumeFlag: '--conversation=',
        sessionIdFlag: '--conversation=',
        sessionIdOnResumeOnly: true,
        resumeWithoutSessionFlag: '-c',
      }
    );

    expect(result.args).toEqual(['--conversation=native-1']);
  });

  it('omits the session id flag on fresh spawns when sessionIdOnResumeOnly is set', () => {
    const result = buildStandardCommand(
      {
        cli: 'agy',
        autoApprove: false,
        sessionId: 'conversation-1',
        isResuming: false,
        model: '',
      },
      {
        resumeFlag: '--conversation=',
        sessionIdFlag: '--conversation=',
        sessionIdOnResumeOnly: true,
        resumeWithoutSessionFlag: '-c',
      }
    );

    expect(result.args).toEqual([]);
  });

  it('falls back to resumeWithoutSessionFlag when no provider session id was captured', () => {
    const result = buildStandardCommand(
      {
        cli: 'agy',
        autoApprove: false,
        sessionId: 'conversation-1',
        isResuming: true,
        model: '',
      },
      {
        resumeFlag: '--conversation=',
        sessionIdFlag: '--conversation=',
        sessionIdOnResumeOnly: true,
        resumeWithoutSessionFlag: '-c',
      }
    );

    expect(result.args).toEqual(['-c']);
  });

  it('injects modelFlag when ctx.model is non-empty', () => {
    const result = buildStandardCommand(
      {
        cli: 'claude',
        autoApprove: false,
        sessionId: 'conv-1',
        isResuming: false,
        model: 'sonnet',
      },
      {
        modelFlag: '--model',
        initialPromptFlag: '',
      }
    );

    expect(result.args).toContain('--model');
    expect(result.args).toContain('sonnet');
    const modelIdx = result.args.indexOf('--model');
    expect(result.args[modelIdx + 1]).toBe('sonnet');
  });

  it('does not inject modelFlag when ctx.model is empty', () => {
    const result = buildStandardCommand(
      {
        cli: 'claude',
        autoApprove: false,
        sessionId: 'conv-1',
        isResuming: false,
        model: '',
      },
      {
        modelFlag: '--model',
        initialPromptFlag: '',
      }
    );

    expect(result.args).not.toContain('--model');
  });

  it('injects short modelFlag (-m) for codex style', () => {
    const result = buildStandardCommand(
      {
        cli: 'codex',
        autoApprove: false,
        sessionId: 'conv-1',
        isResuming: false,
        model: 'gpt-5-codex',
      },
      {
        modelFlag: '-m',
        initialPromptFlag: '',
      }
    );

    const mIdx = result.args.indexOf('-m');
    expect(mIdx).toBeGreaterThanOrEqual(0);
    expect(result.args[mIdx + 1]).toBe('gpt-5-codex');
  });

  it('sets sessionDbEnv to a per-session database path', () => {
    const result = buildStandardCommand(
      {
        cli: 'opencode',
        autoApprove: false,
        sessionId: 'ses-abc123',
        isResuming: false,
        model: '',
      },
      {
        sessionDbEnv: 'OPENCODE_DB',
        sessionDbBase: '/custom/path/opencode',
      }
    );

    expect(result.args).not.toContain('--data-dir');
    expect(result.env.OPENCODE_DB).toBe('/custom/path/opencode/ses-abc123.db');
  });

  it('resolves the default session database base in code, not as a literal $HOME', () => {
    const result = buildStandardCommand(
      {
        cli: 'opencode',
        autoApprove: false,
        sessionId: 'ses-abc123',
        isResuming: false,
        model: '',
      },
      {
        sessionDbEnv: 'OPENCODE_DB',
      }
    );

    expect(result.env.OPENCODE_DB).toContain('ses-abc123.db');
    expect(result.env.OPENCODE_DB).not.toContain('$HOME');
    expect(result.env.OPENCODE_DB).toContain('opencode');
  });

  it('uses the same session database path when resuming', () => {
    const spec = {
      sessionDbEnv: 'OPENCODE_DB',
      sessionDbBase: '/custom/path/opencode',
    };
    const fresh = buildStandardCommand(
      {
        cli: 'opencode',
        autoApprove: false,
        sessionId: 'ses-abc123',
        isResuming: false,
        model: '',
      },
      spec
    );
    const resumed = buildStandardCommand(
      {
        cli: 'opencode',
        autoApprove: false,
        sessionId: 'ses-abc123',
        providerSessionId: 'ses-abc123',
        isResuming: true,
        model: '',
      },
      spec
    );

    expect(resumed.env.OPENCODE_DB).toBe(fresh.env.OPENCODE_DB);
  });

  it('does not set sessionDbEnv when sessionId is missing', () => {
    const result = buildStandardCommand(
      {
        cli: 'opencode',
        autoApprove: false,
        isResuming: false,
        model: '',
      },
      {
        sessionDbEnv: 'OPENCODE_DB',
      }
    );

    expect(result.env.OPENCODE_DB).toBeUndefined();
  });

  it('does not set a session database env when none is specified', () => {
    const result = buildStandardCommand(
      {
        cli: 'opencode',
        autoApprove: false,
        sessionId: 'ses-abc123',
        isResuming: false,
        model: '',
      },
      {}
    );

    expect(result.env.OPENCODE_DB).toBeUndefined();
  });
});
