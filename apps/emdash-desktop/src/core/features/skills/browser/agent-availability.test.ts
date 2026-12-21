import { describe, expect, it } from 'vitest';
import { agentAvailability } from './agent-availability';

const skill = (linked: string[], skipped: string[], failed: string[]) =>
  ({ agentLinks: { linked, skipped, failed } }) as Parameters<typeof agentAvailability>[0];

describe('agentAvailability', () => {
  it('names the agents a skill reaches', () => {
    expect(agentAvailability(skill(['~/.agents/skills', '~/.claude/skills'], [], []))).toBe(
      'Available to agents that read ~/.agents/skills and Claude Code.'
    );
  });

  it('distinguishes an older workspace server that omits agent links', () => {
    expect(agentAvailability({} as Parameters<typeof agentAvailability>[0])).toBe(
      'Agent linking is unavailable from this workspace server. Update the workspace server to enable agent linking.'
    );
  });

  it('describes a missing local skill as unlinked', () => {
    expect(agentAvailability(undefined)).toBe('Not linked for any agent.');
  });

  it('tells an entry that is already there apart from a link that could not be made', () => {
    expect(agentAvailability(skill(['~/.agents/skills'], ['~/.claude/skills'], []))).toBe(
      'Available to agents that read ~/.agents/skills. ' +
        'Not linked in ~/.claude/skills: something with this name is there.'
    );
    expect(agentAvailability(skill([], [], ['~/.agents/skills (EACCES)']))).toBe(
      'Not linked for any agent. Could not link in ~/.agents/skills (EACCES).'
    );
  });
});
